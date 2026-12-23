import {
  SessionGoalSnapshot,
  SessionSystemUpdateKind as SessionSystemUpdateKindSchema,
  SessionSystemUpdatePayload,
  TimelineAnnotations,
  XaiProviderAccountAuthoritySnapshotV1,
  isChildLifecycleSystemUpdateKind,
  stableJson,
} from "@opengeni/contracts";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { automationRunPresentation } from "../automation-run-presentation";
import { UUID_PATTERN } from "../column-values";
import { type Database, rawRows } from "../database";
import {
  agentSelectionNotes,
  inboxOrigin,
  loadInboxExecutionContext,
  turnHuman,
} from "../inbox-execution-context";
import { fromPostgresLosslessJson, fromPostgresLosslessText } from "../lossless-json";
import { sessionMachineOwnerSubject, waitsForMachineOwnerSql } from "../machine-owner-wait";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import { SessionControlInvariantError } from "../session-control/errors";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { UPDATE_ADMISSION_REFUSED_REASON } from "../session-meaningful-events";
import { isSessionRealtimeDelegationTurnMetadata } from "../session-realtime-ledger/delegation";
import {
  CLAIM_REFUSAL_METADATA_KEY,
  inSteerGivenOrder,
  steerClaimRefusedSql,
  steerGivenSequenceSql,
} from "../steer-order";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import { subscriptionAuthorityCompatForCarriersInTransaction } from "../subscription-core-acceptance-authority";
import { namedSubjectLeftWorkspace } from "../workspaces/authority";
import { agentSteerGivenAfter, runnableMachineSteerTx } from "./pending-steer";
import { readTurnDispatchMetadata } from "./turn-metadata";
import { whileAdmitting } from "./update-refusal";

export type SessionWorkTrigger = { kind: "next" } | { kind: "approval"; triggerEventId: string };

export const MAX_INTERNAL_UPDATE_BYTES = 64 * 1024;

export const MAX_INTERNAL_UPDATE_BATCH_MEMBERS = 100;

export const MAX_INTERNAL_UPDATE_BATCH_BYTES = 256 * 1024;

const MAX_INTERNAL_UPDATE_EVENT_SUMMARY_BYTES = 512;

const MAX_INTERNAL_UPDATE_EVENT_SOURCE_BYTES = 256;

type BoundedSystemUpdate = Pick<
  typeof schema.sessionSystemUpdates.$inferSelect,
  | "id"
  | "kind"
  | "classification"
  | "sourceId"
  | "summary"
  | "payload"
  | "lineage"
  | "personalConnectionDelegations"
  | "mcpAccountBindings"
  | "xaiProviderAccountAuthoritySnapshot"
  | "claudeProviderAccountAuthoritySnapshot"
  | "scheduledTaskRunId"
  | "subscriptionAuthority"
>;

export type FrozenXaiExecutionAuthority = {
  snapshot: XaiProviderAccountAuthoritySnapshotV1;
  subjectId: string | null;
};

function frozenSubscriptionExecutionAuthority(
  update: Pick<
    BoundedSystemUpdate,
    | "id"
    | "lineage"
    | "xaiProviderAccountAuthoritySnapshot"
    | "claudeProviderAccountAuthoritySnapshot"
  >,
  provider: "xai" | "claude",
): FrozenXaiExecutionAuthority {
  const snapshot = XaiProviderAccountAuthoritySnapshotV1.parse(
    provider === "xai"
      ? update.xaiProviderAccountAuthoritySnapshot
      : update.claudeProviderAccountAuthoritySnapshot,
  );
  if (snapshot.scope !== "user") return { snapshot, subjectId: null };
  const subjectId =
    update.lineage[provider === "xai" ? "xaiAuthoritySubjectId" : "claudeAuthoritySubjectId"];
  if (typeof subjectId !== "string" || subjectId.trim().length === 0)
    throw new Error(`User-scoped ${provider} system update has no causal subject: ${update.id}`);
  return { snapshot, subjectId };
}

export const frozenXaiExecutionAuthority = (
  update: Parameters<typeof frozenSubscriptionExecutionAuthority>[0],
) => frozenSubscriptionExecutionAuthority(update, "xai");

export const frozenClaudeExecutionAuthority = (
  update: Parameters<typeof frozenSubscriptionExecutionAuthority>[0],
) => frozenSubscriptionExecutionAuthority(update, "claude");

function systemUpdateExecutionAuthorityKey(
  update: BoundedSystemUpdate,
  compatAuthority?: Readonly<Record<string, unknown>>,
): string {
  const personalConnectionDelegations = parsedPersonalConnectionDelegations(
    update.personalConnectionDelegations,
    `session_system_updates:${update.id}`,
  );
  return stableJson({
    personalConnectionDelegations,
    mcpAccountBindings: parseAcceptedMcpAccountBindings(update.mcpAccountBindings),
    xai: frozenXaiExecutionAuthority(update),
    claude: frozenClaudeExecutionAuthority(update),
    connectionAuthoritySubjectId:
      personalConnectionDelegations.length > 0
        ? (update.lineage.connectionAuthoritySubjectId ?? null)
        : null,
    scheduledTaskRunId: update.scheduledTaskRunId,
    // Codex v2 (M3 PR 3b): updates frozen with different values never share
    // one internal turn.
    codexV2: update.subscriptionAuthority ?? null,
    // After a provider's own drained cutover (M4 PR 0b): its effective
    // accepted authority, because its post-cutover v1 default equals a real
    // pre-cutover `workspace` value. Absent while no provider holds records.
    ...(compatAuthority === undefined ? {} : { compatAuthority }),
  });
}

/** 0716's effective authority for post-receipt work without a v2 entry or record. */
function isPostReceiptWithoutAuthority(value: unknown): boolean {
  return stableJson(value ?? null) === stableJson({ authority: "none" });
}

export function systemUpdateCausalHumanTurnId(
  update: Pick<BoundedSystemUpdate, "kind" | "lineage">,
): string | null {
  const lineage =
    update.lineage && typeof update.lineage === "object" && !Array.isArray(update.lineage)
      ? (update.lineage as Record<string, unknown>)
      : null;
  const value = isChildLifecycleSystemUpdateKind(update.kind)
    ? lineage?.parentTurnId
    : update.kind === "goal_continuation" ||
        update.kind === "background_command_result" ||
        update.kind === "session_wait_timeout" ||
        update.kind === "capability_setup_completed" ||
        update.kind === "secret_use_approval_decided"
      ? lineage?.causalTurnId
      : null;
  if (typeof value !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value)) {
    return null;
  }
  return value;
}

export function agentCommandCausalActor(update: Pick<BoundedSystemUpdate, "kind" | "lineage">): {
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
} | null {
  if (update.kind !== "agent_steer_instruction" && update.kind !== "agent_message") return null;
  const lineage =
    update.lineage && typeof update.lineage === "object" && !Array.isArray(update.lineage)
      ? (update.lineage as Record<string, unknown>)
      : null;
  const sessionId = lineage?.callerSessionId;
  const turnId = lineage?.callerTurnId;
  const attemptId = lineage?.callerAttemptId;
  const executionGeneration = lineage?.callerExecutionGeneration;
  if (
    typeof sessionId !== "string" ||
    typeof turnId !== "string" ||
    typeof attemptId !== "string" ||
    !UUID_PATTERN.test(sessionId) ||
    !UUID_PATTERN.test(turnId) ||
    !UUID_PATTERN.test(attemptId) ||
    typeof executionGeneration !== "number" ||
    !Number.isSafeInteger(executionGeneration) ||
    executionGeneration < 1
  ) {
    return null;
  }
  return { sessionId, turnId, attemptId, executionGeneration };
}

function systemUpdateCausalExecutionKey(
  update: Pick<BoundedSystemUpdate, "id" | "kind" | "lineage">,
  causalExecutionKeys: ReadonlyMap<string, string | null>,
  receivingSessionId: string,
): string | null {
  const targetTurnId = systemUpdateCausalHumanTurnId(update);
  if (targetTurnId) {
    const human = causalExecutionKeys.get(`${receivingSessionId}:${targetTurnId}`);
    return human ? `target-human:${human}` : `target-turn:${targetTurnId}`;
  }
  if (
    isChildLifecycleSystemUpdateKind(update.kind) ||
    update.kind === "goal_continuation" ||
    update.kind === "background_command_result" ||
    update.kind === "session_wait_timeout" ||
    update.kind === "capability_setup_completed" ||
    update.kind === "secret_use_approval_decided"
  ) {
    // Malformed historical authority-bearing rows still own distinct claims.
    // They may carry ordinary authority-neutral context, but they must never
    // borrow another child, goal, or Steer's causal principal.
    return `${update.kind}-update:${update.id}`;
  }
  if (update.kind !== "agent_steer_instruction" && update.kind !== "agent_message") return null;
  const actor = agentCommandCausalActor(update);
  if (actor) {
    if (update.kind === "agent_message") {
      const human = causalExecutionKeys.get(`${actor.sessionId}:${actor.turnId}`);
      if (human) return `target-human:${human}`;
    }
    return `agent-command:${actor.sessionId}:${actor.turnId}:${actor.attemptId}:${actor.executionGeneration}`;
  }
  // A malformed historical agent command still owns a distinct claim. Let its
  // provenance fallback run without borrowing another authority-bearing
  // update's causal principal.
  return `${update.kind}-update:${update.id}`;
}

function systemUpdatesCanCoalesceForExecution<T extends BoundedSystemUpdate>(
  selected: readonly T[],
  candidate: T,
  causalExecutionKeys: ReadonlyMap<string, string | null>,
  receivingSessionId: string,
  compatAuthority: (update: T) => Readonly<Record<string, unknown>> | undefined,
): boolean {
  const first = selected[0];
  if (
    !first ||
    whileAdmitting(first, () =>
      systemUpdateExecutionAuthorityKey(first, compatAuthority(first)),
    ) !==
      whileAdmitting(candidate, () =>
        systemUpdateExecutionAuthorityKey(candidate, compatAuthority(candidate)),
      )
  ) {
    return false;
  }
  // Steer has first refusal on a batch. Its own caller's messages remain
  // compatible context, but another caller cannot borrow that command identity.
  if (first.kind === "agent_steer_instruction" && candidate.kind === "agent_message") {
    const actor = agentCommandCausalActor(first);
    return actor !== null && stableJson(actor) === stableJson(agentCommandCausalActor(candidate));
  }
  // Null is compatible context (for example an ordinary notice riding with a
  // goal continuation). Once a batch contains frozen causal execution, every
  // further authority-bearing member must have equivalent inherited authority.
  // Ordinary messages resolve their exact sender turn through the same check;
  // Steer and unresolved origins keep their existing caller isolation.
  const selectedCausalKey = selected
    .map((update) =>
      systemUpdateCausalExecutionKey(update, causalExecutionKeys, receivingSessionId),
    )
    .find((key): key is string => key !== null);
  const candidateCausalKey = systemUpdateCausalExecutionKey(
    candidate,
    causalExecutionKeys,
    receivingSessionId,
  );
  return (
    selectedCausalKey === undefined ||
    candidateCausalKey === null ||
    selectedCausalKey === candidateCausalKey
  );
}

export function boundedInternalUpdateEventText(
  value: string,
  maxBytes: number,
): {
  text: string;
  truncated: boolean;
} {
  if (Buffer.byteLength(value) <= maxBytes) return { text: value, truncated: false };
  const suffix = "…";
  const bodyBudget = maxBytes - Buffer.byteLength(suffix);
  const bytes = Buffer.from(value);
  let text = bytes.subarray(0, bodyBudget).toString("utf8");
  if (text.endsWith("\uFFFD")) text = text.slice(0, -1);
  return { text: `${text}${suffix}`, truncated: true };
}

/**
 * The names of the automations behind these updates, by update id. An
 * automation run's own summary is its instructions, which only the agent
 * reads; people see the automation's name.
 */
export async function automationNamesForUpdatesInTransaction(
  tx: Database,
  workspaceId: string,
  updates: readonly Pick<BoundedSystemUpdate, "id" | "kind" | "scheduledTaskRunId">[],
): Promise<ReadonlyMap<string, string>> {
  const runIds = [
    ...new Set(
      updates.flatMap((update) =>
        update.kind === "scheduled_occurrence" && update.scheduledTaskRunId
          ? [update.scheduledTaskRunId]
          : [],
      ),
    ),
  ];
  const names = new Map<string, string>();
  if (runIds.length === 0) return names;
  const rows = await tx
    .select({ runId: schema.scheduledTaskRuns.id, name: schema.scheduledTasks.name })
    .from(schema.scheduledTaskRuns)
    .innerJoin(schema.scheduledTasks, eq(schema.scheduledTasks.id, schema.scheduledTaskRuns.taskId))
    .where(
      and(
        eq(schema.scheduledTaskRuns.workspaceId, workspaceId),
        inArray(schema.scheduledTaskRuns.id, runIds),
      ),
    );
  const byRun = new Map(rows.map((row) => [row.runId, row.name]));
  for (const update of updates) {
    const name = update.scheduledTaskRunId ? byRun.get(update.scheduledTaskRunId) : undefined;
    if (update.kind === "scheduled_occurrence" && name) names.set(update.id, name);
  }
  return names;
}

export function internalUpdateEventMember(
  update: BoundedSystemUpdate,
  automationNames?: ReadonlyMap<string, string>,
) {
  const automation =
    update.kind === "scheduled_occurrence"
      ? automationRunPresentation(update, automationNames?.get(update.id))
      : null;
  const summary = boundedInternalUpdateEventText(
    // People see what happened; only the agent gets the instructions.
    automation?.name ?? update.summary,
    MAX_INTERNAL_UPDATE_EVENT_SUMMARY_BYTES,
  );
  const source = boundedInternalUpdateEventText(
    update.sourceId,
    MAX_INTERNAL_UPDATE_EVENT_SOURCE_BYTES,
  );
  const preview = {
    id: update.id,
    kind: update.kind,
    classification: update.classification,
    sourceId: source.text,
    sourceIdTruncated: source.truncated,
    summary: summary.text,
    summaryTruncated: summary.truncated,
  };
  if (automation) return { ...preview, automation };
  if (update.kind !== "media_generation_result") return preview;
  const payload = SessionSystemUpdatePayload.safeParse(update.payload);
  return payload.success && payload.data.type === "media_generation_result"
    ? { ...preview, result: payload.data }
    : preview;
}

export function systemUpdatesInModelOrder<T extends Pick<BoundedSystemUpdate, "kind">>(
  updates: readonly T[],
): T[] {
  // Selection gives Steer first refusal; model context puts the replacement
  // direction last so an older notice cannot override it.
  return [
    ...updates.filter((update) => update.kind !== "agent_steer_instruction"),
    ...updates.filter((update) => update.kind === "agent_steer_instruction"),
  ];
}

function selectBoundedSystemUpdateBatch<T extends BoundedSystemUpdate>(
  updates: readonly T[],
  canCoalesce: (selected: readonly T[], candidate: T) => boolean = () => true,
  skipIncompatibleCommands = false,
): T[] {
  const selected: T[] = [];
  let selectedBytes = 0;
  for (const update of updates) {
    if (selected[0] && !canCoalesce(selected, update)) {
      if (skipIncompatibleCommands && update.kind === "background_command_result") continue;
      break;
    }
    const updateBytes = Buffer.byteLength(
      JSON.stringify({
        id: update.id,
        kind: update.kind,
        classification: update.classification,
        sourceId: update.sourceId,
        summary: update.summary,
        payload: update.payload,
        lineage: update.lineage,
      }),
    );
    if (
      selected.length >= MAX_INTERNAL_UPDATE_BATCH_MEMBERS ||
      // One individually large canonical input must still make progress. The
      // model/context boundary may reject it explicitly, but the queue cannot
      // wedge forever merely because the coalescing target is smaller.
      (selected.length > 0 && selectedBytes + updateBytes > MAX_INTERNAL_UPDATE_BATCH_BYTES)
    ) {
      break;
    }
    selected.push(update);
    selectedBytes += updateBytes;
  }
  return selected;
}

export function recognizedInboxPayload(
  update: Pick<
    typeof schema.sessionSystemUpdates.$inferSelect,
    "kind" | "payload" | "payloadCodecVersion"
  >,
): SessionSystemUpdatePayload | null {
  const parsed = SessionSystemUpdatePayload.safeParse(
    fromPostgresLosslessJson(update.payload, update.payloadCodecVersion),
  );
  return SessionSystemUpdateKindSchema.safeParse(update.kind).success && parsed.success
    ? parsed.data
    : null;
}

/** Match claim's bounded read before validation, including goal supersession.
 * Callers retain database ordering; Date would discard timestamp precision. */
export function pendingInboxReadWindow(
  updates: Array<typeof schema.sessionSystemUpdates.$inferSelect>,
  supersedeGoalContinuations: boolean,
) {
  const steer = updates.find((update) => update.kind === "agent_steer_instruction");
  const ordinary = updates
    .filter(
      (update) =>
        update.kind !== "agent_steer_instruction" &&
        (!(steer || supersedeGoalContinuations) || update.kind !== "goal_continuation"),
    )
    .slice(0, MAX_INTERNAL_UPDATE_BATCH_MEMBERS + (steer ? 0 : 1));
  return steer ? [steer, ...ordinary] : ordinary;
}

/** Select execution ownership before grouping canonical input; never rewrite producer receipts. */
export async function planInboxBatch(
  tx: Database,
  session: Pick<
    typeof schema.sessions.$inferSelect,
    "id" | "accountId" | "workspaceId" | "executionContextTurnId"
  >,
  updates: Array<typeof schema.sessionSystemUpdates.$inferSelect>,
  receivingTurn?: typeof schema.sessionTurns.$inferSelect,
): Promise<{
  updates: Array<typeof schema.sessionSystemUpdates.$inferSelect>;
  receiverContext: typeof schema.sessionTurns.$inferSelect | null;
  selectionNotes: Record<string, string>;
}> {
  const loaded = await loadInboxExecutionContext(tx, {
    accountId: session.accountId,
    workspaceId: session.workspaceId,
    sessionId: session.id,
    contextTurnId: receivingTurn?.id ?? session.executionContextTurnId,
    updates,
  });
  // Effective accepted authority per provider holding compatibility records
  // (empty, and so absent from every key, until a provider's own cutover).
  const compat = await subscriptionAuthorityCompatForCarriersInTransaction(tx, {
    workspaceId: session.workspaceId,
    carriers: [
      ...(loaded.context ? [{ kind: "session_turn" as const, id: loaded.context.id }] : []),
      ...updates.map((update) => ({ kind: "session_system_update" as const, id: update.id })),
    ],
  });
  const compatOf = (key: string) => (compat.size === 0 ? undefined : (compat.get(key) ?? {}));
  const updateCompat = (update: typeof schema.sessionSystemUpdates.$inferSelect) =>
    compatOf(`session_system_update:${update.id}`);
  const compatible = (update: typeof schema.sessionSystemUpdates.$inferSelect) => {
    if (loaded.eligibleIds.has(update.id)) return true;
    const context = loaded.context;
    if (
      context &&
      receivingTurn?.metadata.delivery === "steer" &&
      update.kind === "agent_steer_instruction"
    ) {
      const actor = inboxOrigin(update, session.id);
      const origin = actor ? loaded.origins.get(actor.turnId) : undefined;
      return Boolean(
        origin &&
        origin.sessionId === actor?.sessionId &&
        !origin.externalLink &&
        turnHuman(origin) &&
        turnHuman(origin) === turnHuman(context),
      );
    }
    if (
      !context ||
      update.scheduledTaskRunId ||
      update.kind === "agent_steer_instruction" ||
      update.kind === "agent_message" ||
      isChildLifecycleSystemUpdateKind(update.kind)
    )
      return false;
    const human = turnHuman(context);
    const ownCompat = updateCompat(update);
    const contextCompat = compatOf(`session_turn:${context.id}`);
    const contextReceipt = {
      ...update,
      personalConnectionDelegations: context.personalConnectionDelegations,
      mcpAccountBindings: context.mcpAccountBindings,
      xaiProviderAccountAuthoritySnapshot: context.xaiProviderAccountAuthoritySnapshot,
      claudeProviderAccountAuthoritySnapshot: context.claudeProviderAccountAuthoritySnapshot,
      // A Codex v2 value frozen on the update must equal the context's; an
      // update that froze none follows the v1 rule above and the delivering
      // turn copies the receiving context's value.
      subscriptionAuthority:
        update.subscriptionAuthority == null ? null : context.subscriptionAuthority,
      lineage: {
        connectionAuthoritySubjectId: human,
        xaiAuthoritySubjectId: human,
        claudeAuthoritySubjectId: human,
      },
    };
    // The provider's effective authority must equal the context's, unless
    // the update froze no v2 value and is post-receipt work without a record:
    // like a Codex value it froze none of, it follows the context (the 0608
    // fence applies the same rule).
    const receiptCompat =
      ownCompat === undefined
        ? undefined
        : Object.fromEntries(
            Object.keys(ownCompat).map((provider) => [
              provider,
              update.subscriptionAuthority == null &&
              isPostReceiptWithoutAuthority(ownCompat[provider])
                ? ownCompat[provider]
                : (contextCompat?.[provider] ?? null),
            ]),
          );
    const causalKey = systemUpdateCausalExecutionKey(update, loaded.causalKeys, session.id);
    const ownKey = loaded.causalKeys.get(`${session.id}:${context.id}`);
    return (
      whileAdmitting(update, () => systemUpdateExecutionAuthorityKey(update, ownCompat)) ===
        // The receiving context's data, not this update's.
        systemUpdateExecutionAuthorityKey(contextReceipt, receiptCompat) &&
      (causalKey === null || (ownKey !== null && causalKey === `target-human:${ownKey}`))
    );
  };
  const receiverOwned = Boolean(
    receivingTurn ||
    (updates[0] &&
      loaded.context &&
      !loaded.context.externalLink &&
      (loaded.eligibleIds.has(updates[0].id) ||
        // A setup continuation stands in for the person's own "done", and a
        // secret approval answer for their own "go ahead": like a goal
        // continuation they run in the person's receiving context.
        ((updates[0].kind === "goal_continuation" ||
          updates[0].kind === "capability_setup_completed" ||
          updates[0].kind === "secret_use_approval_decided") &&
          compatible(updates[0])))),
  );
  // A turn in a receiving context carries that context's own accounts: the
  // database allows no others. Once its person left, their accounts may not be
  // used, so the input runs on its own authority, without them. Each of their
  // accounts has a delegation.
  if (
    receiverOwned &&
    !receivingTurn &&
    loaded.context &&
    loaded.context.personalConnectionDelegations.length > 0 &&
    (await peopleWhoLeft(tx, session, [turnHuman(loaded.context)])).size > 0
  ) {
    return planInboxBatch(tx, { ...session, executionContextTurnId: null }, updates);
  }
  const candidates = receiverOwned && updates[0] && !compatible(updates[0]) ? [] : updates;
  const selected = selectBoundedSystemUpdateBatch(
    candidates,
    (prior, candidate) =>
      receiverOwned
        ? compatible(candidate)
        : systemUpdatesCanCoalesceForExecution(
            prior,
            candidate,
            loaded.causalKeys,
            session.id,
            updateCompat,
          ),
    true,
  );
  const receiver = receiverOwned ? loaded.context : null;
  return {
    updates: selected,
    receiverContext: receiver,
    selectionNotes: receiver ? agentSelectionNotes(selected, receiver, loaded.origins) : {},
  };
}

/**
 * Record that these queued Steers' claim was refused. The row version stays,
 * so the person's view of the message still sends, edits or removes it.
 */
export async function markSteersRefused(
  tx: Database,
  workspaceId: string,
  turnIds: string[],
): Promise<void> {
  const turns = schema.sessionTurns;
  await tx
    .update(turns)
    .set({
      metadata: sql`${turns.metadata} || jsonb_build_object(${CLAIM_REFUSAL_METADATA_KEY}::text, 'refused'::text)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(turns.workspaceId, workspaceId),
        inArray(turns.id, turnIds),
        eq(turns.status, "queued"),
        // A turn that already started, or belongs to a scheduled run, only
        // ever ends through its own settlement.
        isNull(turns.startedAt),
        isNull(turns.scheduledTaskRunId),
        sql`${turns.metadata} ->> 'delivery' = 'steer'`,
        sql`not ${steerClaimRefusedSql()}`,
      ),
    );
}

/** The queued messages one claim takes, in the order the agent reads them. */
export type QueuedSessionClaim = {
  /** Read by the claimed turn before its own batch; none of them ever runs. */
  before: Array<{ turn: typeof schema.sessionTurns.$inferSelect; waitedForMachineOwner: boolean }>;
  /** The same, but given after the automation run that starts the turn, so read after it. */
  after: QueuedSessionClaim["before"];
  /** The last one is the claimed turn. Empty when there is none to claim. */
  batch: Array<typeof schema.sessionTurns.$inferSelect>;
  /** Messages it would read, but whose sender has left: they end unread. */
  withdrawn: Array<typeof schema.sessionTurns.$inferSelect>;
  /** The Agent Steer that may start a turn (`runnableAgentSteerUpdateIdTx`). */
  agentSteerId: string | null;
  /** Without one, the automation run that interrupts the chat (`runnableMachineSteerTx`). */
  interruptingRunUpdateId: string | null;
};

/**
 * Which of these subjects are people who provably left the workspace. An API
 * key or service never belongs to it, so only people count. Read live: access
 * may have come back since.
 */
async function peopleWhoLeft(
  tx: Database,
  session: Pick<typeof schema.sessions.$inferSelect, "accountId" | "workspaceId">,
  subjects: Iterable<string | null>,
): Promise<Set<string>> {
  const left = new Set<string>();
  for (const subjectId of new Set(subjects)) {
    if (
      subjectId !== null &&
      /^(user|external_user):/.test(subjectId) &&
      (await namedSubjectLeftWorkspace(tx, {
        accountId: session.accountId,
        workspaceId: session.workspaceId,
        subjectId,
      }))
    )
      left.add(subjectId);
  }
  return left;
}

/** The person an agent's message or Steer speaks for left the workspace. */
export class MessageSenderLeftWorkspaceError extends Error {
  constructor() {
    super("The person this agent message was sent for no longer has access to the workspace");
    this.name = "MessageSenderLeftWorkspaceError";
  }
}

/**
 * An agent's message or Steer is new direction in the name of the person that
 * agent works for. Once that person provably left, it is refused, like a
 * message they sent themselves (`turnsWhoseSenderLeft`). Results and goals are
 * not direction from them, so they still run.
 */
export async function refusalOfMessageFromPersonWhoLeft(
  tx: Database,
  session: Pick<typeof schema.sessions.$inferSelect, "accountId" | "workspaceId">,
  update: Pick<BoundedSystemUpdate, "id" | "kind" | "lineage">,
): Promise<MessageSenderLeftWorkspaceError | null> {
  if (update.kind !== "agent_message" && update.kind !== "agent_steer_instruction") return null;
  // The sender's frozen person, else the person of the turn that sent it.
  let person = update.lineage?.connectionAuthoritySubjectId;
  const actor = typeof person === "string" ? null : agentCommandCausalActor(update);
  if (actor) {
    const [turn] = await tx
      .select({
        initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
        initiatorKind: schema.sessionTurns.initiatorKind,
        initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
      })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, session.workspaceId),
          eq(schema.sessionTurns.sessionId, actor.sessionId),
          eq(schema.sessionTurns.id, actor.turnId),
        ),
      )
      .limit(1);
    person = turn && turnHuman(turn);
  }
  if (typeof person !== "string") return null;
  return (await peopleWhoLeft(tx, session, [person.trim()])).size > 0
    ? new MessageSenderLeftWorkspaceError()
    : null;
}

/**
 * Drop one pending update that can never be admitted and say so on the
 * timeline: the payload of its `system.update.cancelled` event, which the
 * caller writes in the same transaction. Null when it is no longer pending.
 * The caller holds the session lock every claim takes.
 */
export async function refusePendingUpdateInTransaction(
  tx: Database,
  session: Pick<typeof schema.sessions.$inferSelect, "id" | "workspaceId">,
  updateId: string,
  errorClass: string | undefined,
) {
  const [refused] = await tx
    .update(schema.sessionSystemUpdates)
    .set({ state: "failed" })
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, session.workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, session.id),
        eq(schema.sessionSystemUpdates.id, updateId),
        eq(schema.sessionSystemUpdates.state, "pending"),
      ),
    )
    .returning();
  if (!refused) return null;
  const automationNames = await automationNamesForUpdatesInTransaction(tx, session.workspaceId, [
    refused,
  ]);
  return {
    refused,
    payload: {
      updateIds: [refused.id],
      count: 1,
      reason: UPDATE_ADMISSION_REFUSED_REASON,
      ...(errorClass ? { errorClass } : {}),
      members: [internalUpdateEventMember(refused, automationNames)],
    },
  };
}

/** Which of these turns' senders provably left. A bare refusal does not name
 * its cause, so this asks again. */
async function turnsWhoseSenderLeft(
  tx: Database,
  session: Pick<typeof schema.sessions.$inferSelect, "accountId" | "workspaceId">,
  turns: Array<typeof schema.sessionTurns.$inferSelect>,
): Promise<Set<string>> {
  const sender = (turn: (typeof turns)[number]) => turnHuman(turn)?.trim() ?? null;
  const left = await peopleWhoLeft(tx, session, turns.map(sender));
  return new Set(turns.filter((turn) => left.has(sender(turn) ?? "")).map((turn) => turn.id));
}

/** The most ordinary messages one interrupting run's turn reads; the oldest first. */
const RUN_READS_SENDS_LIMIT = 50;

/** When the pending update of an automation run arrived, on the session's event sequence. */
async function automationRunGivenSequence(
  tx: Database,
  session: Pick<typeof schema.sessions.$inferSelect, "id" | "workspaceId">,
  updateId: string,
): Promise<number | null> {
  const [row] = await rawRows<{ given: string | number }>(
    tx,
    sql`select given.sequence as given
      from session_system_updates pending
      join scheduled_task_runs run
        on run.workspace_id = pending.workspace_id and run.id = pending.scheduled_task_run_id
      join session_events given
        on given.workspace_id = run.workspace_id and given.id = run.trigger_event_id
      where pending.workspace_id = ${session.workspaceId}
        and pending.session_id = ${session.id} and pending.id = ${updateId}`,
  );
  return row ? Number(row.given) : null;
}

/** The session lock must already be held. Shared with pre-claim failure settlement
 * so a failed batch claim is attributed to the same logical turn.
 *
 * On a personal machine, messages from anyone but its owner wait
 * (`machine-owner-wait.ts`): they are never the head. `before` has the ones
 * sent before the owner's claimed head (queued ahead of it, or sent before an
 * owner's Steer that jumped them), which that turn takes in as context ahead of
 * its own prompt.
 *
 * A Steer whose claim was refused (`CLAIM_REFUSAL_METADATA_KEY`) does not hold
 * back a newer one that can run. Reading a message needs none of what refused
 * it, so the newer one reads it first, like any older Steer: it is in `before`.
 * Any message in `before` whose sender left is in `withdrawn` instead. With an
 * empty batch both belong to the turn that the pending Agent Steer starts.
 *
 * An automation run that interrupts the chat goes ahead of ordinary queued
 * messages, so its turn reads them too (`before` and `after`, in the order
 * everything was given). Otherwise a run during every turn would hold a
 * person's message back forever. They are taken only with the run's own claim:
 * a run that is refused leaves them queued. */
export async function selectQueuedSessionClaimBatch(
  tx: Database,
  session: typeof schema.sessions.$inferSelect,
): Promise<QueuedSessionClaim> {
  const { agentSteerId: pendingAgentSteerId, interruptingRunUpdateId } =
    await runnableMachineSteerTx(tx, session.workspaceId, session.id);
  // Both go ahead of ordinary queued messages, and a person's Steer ahead of
  // both. A run's turn reads the ordinary messages as well.
  const onlySteers = pendingAgentSteerId !== null;
  const runReadsSends = interruptingRunUpdateId !== null;
  const machineOwner = await sessionMachineOwnerSubject(tx, {
    accountId: session.accountId,
    workspaceId: session.workspaceId,
    sessionId: session.id,
  });
  const waits =
    machineOwner === null
      ? sql`false`
      : sql`coalesce(${waitsForMachineOwnerSql(machineOwner)}, false)`;
  // Only fetch full prompt/authority rows for the leading Steer run (or the
  // ordinary head) and the waiting messages it can take in. A long queue of
  // later Sends must not inflate claim memory.
  const previews = (
    await rawRows<{
      id: string;
      version: number;
      waits: boolean;
      send: boolean;
      refused: boolean;
      ahead: boolean;
      given: string | number | null;
    }>(
      tx,
      sql`
    with candidates as (
      select id, version, position, created_at, ${waits} as waits,
        ${steerClaimRefusedSql()} as refused,
        metadata->>'delivery' is distinct from 'steer' as send
      from session_turns
      where workspace_id = ${session.workspaceId} and session_id = ${session.id}
        and status = 'queued' and source in ('user', 'api')
        and (${!onlySteers} or metadata->>'delivery' = 'steer')
    ), ordered as (
      select *,
        count(*) filter (where not waits) over run as runnable,
        count(*) filter (where not waits and send) over run as sends
      from candidates
      window run as (order by position, created_at, id rows unbounded preceding)
    )
    select id, version, waits, send, refused, runnable = 0 as ahead,
      (select ${steerGivenSequenceSql()} from session_turns
        where session_turns.id = ordered.id) as given
    from ordered
    where waits or sends = 0
      or case when ${runReadsSends} then sends <= ${RUN_READS_SENDS_LIMIT} else runnable = 1 end
    order by position, created_at, id`,
    )
  ).map((row) => ({ ...row, given: row.given === null ? null : Number(row.given) }));
  // Queue position puts a Steer ahead of everything still queued, so of two
  // given with nothing running the newer stands first. The agent reads the run
  // in the order it was given: plain ones together in this claim, any other
  // (a voice delegation, a message with files) as its own turn, which hands
  // over to the next before its first model request (`pendingSteerPromptId`).
  // The newest direction then decides, with every earlier one in its history.
  const run = inSteerGivenOrder(
    previews.filter((row) => !row.waits && !(runReadsSends && row.send)),
  );
  // A refused Steer yields to any newer one that can run, also to a pending
  // Agent Steer.
  const newestRunnable = run.map((row) => row.refused).lastIndexOf(false);
  const yields = await Promise.all(
    run.map(
      async (row, index) =>
        row.refused &&
        (index < newestRunnable ||
          (pendingAgentSteerId !== null &&
            row.given !== null &&
            (await agentSteerGivenAfter(
              tx,
              session.workspaceId,
              session.id,
              pendingAgentSteerId,
              row.given,
            )))),
    ),
  );
  const claimable = run.filter((_, index) => !yields[index]);
  const head = claimable[0];
  const headIndex = head ? run.indexOf(head) : run.length;
  const taken = [
    // Waiting messages the claimed turn takes in: those sent before it, or
    // queued ahead of an ordinary Send.
    ...previews.filter(
      (row) =>
        head &&
        row.waits &&
        ((head.send && row.ahead) ||
          (row.given !== null && head.given !== null && row.given < head.given)),
    ),
    // Refused Steers given before it.
    ...run.filter((_, index) => yields[index] && index < headIndex),
    // Ordinary messages the interrupting run's turn reads. A Steer's turn
    // leaves them queued, for that run after it.
    ...previews.filter((row) => runReadsSends && !head && !row.waits && row.send),
  ];
  if (claimable.length + taken.length === 0) {
    return {
      before: [],
      after: [],
      batch: [],
      withdrawn: [],
      agentSteerId: pendingAgentSteerId,
      interruptingRunUpdateId,
    };
  }
  const locked = await lockSessionEventWriteRows(tx, {
    workspaceId: session.workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    turnIds: [...claimable, ...taken].map((turn) => turn.id),
  });
  const lockedById = new Map(locked.turns.map((turn) => [turn.id, turn]));
  const lockedTurn = (preview: (typeof previews)[number]) => {
    const turn = lockedById.get(preview.id);
    if (
      !turn ||
      turn.accountId !== session.accountId ||
      turn.sessionId !== session.id ||
      turn.status !== "queued" ||
      turn.version !== preview.version
    ) {
      throw new SessionControlInvariantError(
        "Queued claim selection changed under the session lock",
      );
    }
    return turn;
  };
  type QueuedTurn = ReturnType<typeof lockedTurn>;
  const queued = claimable.map(lockedTurn);
  const plainSteer = (turn: QueuedTurn) =>
    turn.metadata?.delivery === "steer" &&
    turn.executionGeneration === 0 &&
    turn.activeAttemptId === null &&
    turn.startedAt === null &&
    turn.scheduledTaskRunId === null &&
    !isSessionRealtimeDelegationTurnMetadata(turn.metadata) &&
    Array.isArray(turn.resources) &&
    turn.resources.length === 0 &&
    turn.personalResourceAttachmentSummary === null;
  // Validate before adding another member: a corrupt member must remain the
  // target of the ordinary claim/failure path, not fail an unrelated last row.
  const validHistory = (turn: QueuedTurn) => {
    try {
      const dispatch = readTurnDispatchMetadata(turn.metadata);
      if (dispatch.kind === "malformed" || dispatch.generation >= Number.MAX_SAFE_INTEGER)
        return false;
      TimelineAnnotations.parse(turn.annotations);
      if (turn.goalSnapshot !== null) SessionGoalSnapshot.parse(turn.goalSnapshot);
      fromPostgresLosslessText(turn.prompt, turn.promptCodecVersion);
      return true;
    } catch {
      return false;
    }
  };
  // A waiting or refused message given between two Steers is read between them,
  // so they are claimed as separate turns.
  const readBetween = (index: number) =>
    run.indexOf(claimable[index]!) - run.indexOf(claimable[index - 1]!) > 1 ||
    previews.some(
      (row) =>
        row.waits &&
        row.given !== null &&
        row.given > (claimable[index - 1]!.given ?? Infinity) &&
        row.given < (claimable[index]!.given ?? -Infinity),
    );
  const batch = queued.slice(0, 1);
  for (const [index, next] of queued.entries()) {
    if (index === 0) continue;
    const first = queued[0]!;
    if (
      readBetween(index) ||
      !plainSteer(batch[batch.length - 1]!) ||
      !validHistory(batch[batch.length - 1]!) ||
      !plainSteer(next) ||
      next.initiatorKind !== first.initiatorKind ||
      next.initiatorSubjectId !== first.initiatorSubjectId ||
      next.initiatingHumanSubjectId !== first.initiatingHumanSubjectId ||
      stableJson(next.initiatorContext) !== stableJson(first.initiatorContext)
    )
      break;
    batch.push(next);
  }
  // A message whose history cannot be rendered stays queued rather than failing
  // the claim of the one that would read it.
  const read = taken
    .map((row) => ({ ...row, turn: lockedTurn(row) }))
    .filter((row) => validHistory(row.turn))
    .sort(
      (left, right) =>
        left.turn.createdAt.getTime() - right.turn.createdAt.getTime() ||
        left.id.localeCompare(right.id),
    );
  const left = await turnsWhoseSenderLeft(
    tx,
    session,
    read.map((row) => row.turn),
  );
  const runGiven =
    runReadsSends && read.length > 0
      ? await automationRunGivenSequence(tx, session, interruptingRunUpdateId)
      : null;
  const readAfterRun = (row: (typeof read)[number]) =>
    runGiven !== null && row.given !== null && row.given > runGiven && row.send;
  const messages = (rows: typeof read) =>
    rows.map((row) => ({ turn: row.turn, waitedForMachineOwner: row.waits }));
  const inOrder = inSteerGivenOrder(read).filter((row) => !left.has(row.id));
  return {
    before: messages(inOrder.filter((row) => !readAfterRun(row))),
    after: messages(inOrder.filter(readAfterRun)),
    batch,
    withdrawn: read.filter((row) => left.has(row.id)).map((row) => row.turn),
    agentSteerId: pendingAgentSteerId,
    interruptingRunUpdateId,
  };
}
