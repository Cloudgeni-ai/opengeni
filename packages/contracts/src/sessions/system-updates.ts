import { z } from "zod";
import * as primitives from "../primitives";
import { McpPersonalConnectionSummary } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { ScheduledOccurrenceEvents } from "../event-triggers";
import { ResourceRef } from "../files/resources";
import { ToolRef } from "../tools/tool-refs";
import { MediaGenerationResult } from "../video-generation";
import { SessionCommandFailure } from "./background-commands";
import { EffectiveSessionControl } from "./control";
import { utf8Bytes, utf8PrefixForResult, utf8SuffixForResult } from "./event-compact-results";
import { SessionTurn } from "./turns";

export const SystemUpdateClassification = /* @__PURE__ */ defineSchema(() =>
  z.enum(["success", "failure", "action_required", "info"]),
);

export type SystemUpdateClassification = z.infer<typeof SystemUpdateClassification>;

export const SessionSystemUpdateKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "scheduled_occurrence",
    "goal_continuation",
    "agent_message",
    "agent_steer_instruction",
    "session_wait_timeout",
    "background_command_result",
    "child_terminal_result",
    "media_generation_result",
    "child_requires_action",
    "child_requires_action_resolved",
    "child_paused",
    "child_waiting_capacity",
    "child_progress",
    "secret_use_approval_decided",
    "capability_setup_completed",
  ]),
);

export type SessionSystemUpdateKind = z.infer<typeof SessionSystemUpdateKind>;

/**
 * How a newly pending machine input affects an idle receiving session.
 * `immediate` registers a workflow wake in the same commit (the behaviour of
 * every pre-existing kind) and ends a `wait_for_input` hold at the next idle
 * evaluation; `deferred` only inserts the durable pending row plus its
 * `system.update.pending` event and is delivered coalesced with the next claim.
 */
export type SessionSystemUpdateWakeClass = "immediate" | "deferred";

export const SESSION_SYSTEM_UPDATE_WAKE_CLASS: Record<
  SessionSystemUpdateKind,
  SessionSystemUpdateWakeClass
> = {
  scheduled_occurrence: "immediate",
  goal_continuation: "immediate",
  agent_message: "immediate",
  agent_steer_instruction: "immediate",
  session_wait_timeout: "immediate",
  background_command_result: "immediate",
  child_terminal_result: "immediate",
  media_generation_result: "immediate",
  child_requires_action: "immediate",
  child_requires_action_resolved: "deferred",
  child_paused: "deferred",
  // Produced only for a long wait, which the parent must hear about now.
  child_waiting_capacity: "immediate",
  child_progress: "deferred",
  secret_use_approval_decided: "immediate",
  capability_setup_completed: "immediate",
};

/** What an email that waited without its turn has come to. */
export const CONNECTOR_ACTION_UPDATE_STATES = [
  "approved",
  "declined",
  "sent",
  "not_sent",
  "unknown",
] as const;

export type ConnectorActionUpdateState = (typeof CONNECTOR_ACTION_UPDATE_STATES)[number];

/**
 * Kinds a child session's lifecycle produces for its parent. Every one of them
 * travels through `session_system_update_outbox`, and none of them may
 * autonomously wake a parent whose goal is not active.
 */
export const CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS = [
  "child_terminal_result",
  "child_requires_action",
  "child_requires_action_resolved",
  "child_paused",
  "child_waiting_capacity",
  "child_progress",
] as const satisfies readonly SessionSystemUpdateKind[];

export type ChildLifecycleSystemUpdateKind = (typeof CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS)[number];

const CHILD_LIFECYCLE_SYSTEM_UPDATE_KIND_SET: ReadonlySet<string> = new Set(
  CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS,
);

export function isChildLifecycleSystemUpdateKind(
  kind: string,
): kind is ChildLifecycleSystemUpdateKind {
  return CHILD_LIFECYCLE_SYSTEM_UPDATE_KIND_SET.has(kind);
}

/** A child_paused notice requested by a human/API is action-required; an agent pause is informational. */
export function childPausedClassification(
  actorKind: "human" | "api" | "agent",
): "action_required" | "info" {
  return actorKind === "agent" ? "info" : "action_required";
}

/** Whole child_requires_action payload bound (UTF-8 JSON bytes). */
export const CHILD_REQUIRES_ACTION_PAYLOAD_MAX_BYTES = 8 * 1024;

/** Bounded first-question preview inside a child_requires_action notice. */
export const CHILD_REQUIRES_ACTION_QUESTION_PREVIEW_MAX_BYTES = 512;

/** Bounded option label inside a child_requires_action question. */
export const CHILD_REQUIRES_ACTION_OPTION_LABEL_MAX_BYTES = 128;

export const CHILD_REQUIRES_ACTION_MAX_REQUESTS = 20;

export const CHILD_PAUSED_REASON_MAX_BYTES = 2 * 1024;

export const CHILD_PROGRESS_NOTE_MAX_BYTES = 4 * 1024;

/**
 * Revision of the child lifecycle notice protocol rendered in
 * `child-lifecycle-notice-protocol.gen.json`. Bump it for any change an older
 * consumer could see that the rendering does not capture: what a field means,
 * the `sourceId`, dedupe keys, classification, summary or lineage the
 * producers write, or how a consumer supersedes, wakes on or renders a notice.
 *
 * 2: a child's `child_requires_action` may target the nearest ancestor that
 * can act instead of a parent that cannot (new lineage `escalatedFromSessionId`),
 * its resolution follows it there, and it also wakes a parent whose goal is
 * completed.
 *
 * 3: `child_waiting_capacity` is produced only for a long wait (reset far
 * away, unknown, or needing a person), carries `resetsAt`, and wakes the
 * parent immediately instead of riding its next claim.
 *
 * 4: a waiting child produces a further `child_waiting_capacity` for the same
 * waiter when a later check finds its reset later than the parent was told
 * (the time passed without capacity, or a longer limit binds) or unknown; its
 * dedupe key adds that reset (`…:<waiterId>:<resetsAt|unknown>`).
 *
 * 5: new Codex wait notices can name an actionable cause or rate limit. If
 * the cause changes, a new notice adds the child's waiting-event sequence to
 * its dedupe key. Previously stored summaries keep their original text.
 */
export const CHILD_LIFECYCLE_NOTICE_PROTOCOL_REVISION = 5;

/**
 * The byte limit of each `boundedUtf8String` check, keyed by the check, so the
 * notice protocol records limits as data. Validation and JSON Schema output
 * are unaffected.
 */
export const UTF8_BYTE_LIMIT_CHECKS: WeakMap<object, number> = new WeakMap();

const boundedUtf8String = (maxBytes: number) => {
  const schema = primitives.string.refine(
    (value) => new TextEncoder().encode(value).byteLength <= maxBytes,
    { message: `must be at most ${maxBytes} UTF-8 bytes` },
  );
  const check = schema._zod.def.checks?.at(-1);
  if (check) UTF8_BYTE_LIMIT_CHECKS.set(check, maxBytes);
  return schema;
};

/**
 * Compact copy of one question of a child's blocking request: enough for the
 * parent agent to build a valid `session_human_input_respond` answer (question
 * and option ids) without reading the child's history. Never carries secret
 * specs, help text, or option descriptions.
 */
export const ChildRequiresActionQuestion = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string().min(1).max(64),
    kind: z.string().min(1).max(32),
    prompt: boundedUtf8String(CHILD_REQUIRES_ACTION_QUESTION_PREVIEW_MAX_BYTES),
    required: z.boolean(),
    options: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          label: boundedUtf8String(CHILD_REQUIRES_ACTION_OPTION_LABEL_MAX_BYTES),
        }),
      )
      .max(20),
    /** Only a person can answer it (a Skill review); an agent's answer is refused. */
    humanOnly: z.literal(true).optional(),
  }),
);

export type ChildRequiresActionQuestion = z.infer<typeof ChildRequiresActionQuestion>;

export const ChildRequiresActionRequest = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("human_input"),
      requestId: primitives.uuid,
      questionCount: primitives.nonnegativeInteger,
      firstQuestion: boundedUtf8String(CHILD_REQUIRES_ACTION_QUESTION_PREVIEW_MAX_BYTES),
      allowSkip: primitives.boolean,
      expiresAt: primitives.nullableString,
      /**
       * Every question, compact. Absent on older rows and when the whole
       * notice would exceed its byte bound; the parent then reads the
       * child's request itself.
       */
      questions: z.array(ChildRequiresActionQuestion).max(20).optional(),
    }),
    z.object({
      kind: z.literal("approval"),
      approvalId: boundedUtf8String(256),
      toolName: boundedUtf8String(128).nullable(),
    }),
  ]),
);

export type ChildRequiresActionRequest = z.infer<typeof ChildRequiresActionRequest>;

export const ChildRequiresActionPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("child_requires_action"),
      childSessionId: primitives.uuid,
      childTurnId: primitives.uuid,
      childTurnGeneration: primitives.positiveInteger,
      requests: z.array(ChildRequiresActionRequest).max(CHILD_REQUIRES_ACTION_MAX_REQUESTS),
      truncated: primitives.boolean,
    })
    .passthrough(),
);

export type ChildRequiresActionPayload = z.infer<typeof ChildRequiresActionPayload>;

export const ChildRequiresActionResolvedOutcome = /* @__PURE__ */ defineSchema(() =>
  z.enum(["answered", "skipped", "expired", "cancelled", "approved", "rejected"]),
);

export type ChildRequiresActionResolvedOutcome = z.infer<typeof ChildRequiresActionResolvedOutcome>;

export const ChildRequiresActionRespondedByKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["human", "api", "agent_attempt", "system"]),
);

export type ChildRequiresActionRespondedByKind = z.infer<typeof ChildRequiresActionRespondedByKind>;

export const ChildRequiresActionResolvedPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("child_requires_action_resolved"),
      childSessionId: primitives.uuid,
      childTurnId: primitives.uuid,
      childTurnGeneration: primitives.positiveInteger,
      requestId: primitives.nullableUuid,
      approvalId: boundedUtf8String(256).nullable(),
      outcome: ChildRequiresActionResolvedOutcome,
      respondedByKind: ChildRequiresActionRespondedByKind,
    })
    .passthrough(),
);

export type ChildRequiresActionResolvedPayload = z.infer<typeof ChildRequiresActionResolvedPayload>;

export const ChildPausedPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("child_paused"),
      childSessionId: primitives.uuid,
      operationId: primitives.uuid,
      actorKind: z.enum(["human", "api", "agent"]),
      reason: boundedUtf8String(CHILD_PAUSED_REASON_MAX_BYTES).nullable(),
    })
    .passthrough(),
);

export type ChildPausedPayload = z.infer<typeof ChildPausedPayload>;

export const ChildWaitingCapacityPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("child_waiting_capacity"),
      childSessionId: primitives.uuid,
      childTurnId: primitives.uuid,
      provider: z.enum(["codex", "xai", "claude", "antigravity", "cursor", "api_key"]),
      nextCheckAt: primitives.nullableString,
      /** When capacity is expected back; null when nothing says. Absent from older rows. */
      resetsAt: primitives.nullableString.optional(),
    })
    .passthrough(),
);

export type ChildWaitingCapacityPayload = z.infer<typeof ChildWaitingCapacityPayload>;

export const ChildProgressPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("child_progress"),
      childSessionId: primitives.uuid,
      goalId: primitives.uuid,
      objectiveRevision: primitives.nonnegativeInteger,
      operationId: primitives.uuid,
      progressNote: boundedUtf8String(CHILD_PROGRESS_NOTE_MAX_BYTES),
    })
    .passthrough(),
);

export type ChildProgressPayload = z.infer<typeof ChildProgressPayload>;

/** Bound on the capability name copied into a setup-completed update. */
export const CAPABILITY_SETUP_COMPLETED_NAME_MAX_CHARS = 256;

/**
 * The person finished setup from the capability card `cardEventId` that the
 * agent posted. One per card: the producer's dedupe key is the card event.
 */
export const CapabilitySetupCompletedPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("capability_setup_completed"),
      capabilityId: z.string().min(1).max(512),
      name: z.string().min(1).max(CAPABILITY_SETUP_COMPLETED_NAME_MAX_CHARS),
      cardEventId: primitives.uuid,
    })
    .passthrough(),
);

export type CapabilitySetupCompletedPayload = z.infer<typeof CapabilitySetupCompletedPayload>;

/**
 * The one fact the agent receives when a person finishes setup from its card.
 * Written once into the durable update row and replayed verbatim afterwards.
 * Tools are claimed available only when the server verified them in the chat;
 * when the chat's tool list is too long to check, the fact leaves that out.
 */
export function capabilitySetupCompletedSummary(name: string, toolsVerified: boolean): string {
  return toolsVerified
    ? `The person finished setting up ${name} from your request. Its tools are now available, so continue the request that needed it.`
    : `The person finished setting up ${name} from your request, so continue the request that needed it.`;
}

/**
 * Bound, in UTF-8 bytes including the truncation marker, on the child's final
 * answer copied into its `child_terminal_result`. The complete answer stays in
 * the child's durable `turn.completed` event; `nextAction` points at it.
 */
export const CHILD_TERMINAL_RESULT_FINAL_ANSWER_MAX_BYTES = 8 * 1024;

/**
 * The child's final answer, frozen by the idle settlement that produced the
 * terminal result. `sequence` is the child's result-bearing `turn.completed`
 * event whose output `text` copies. A truncated copy keeps the head and the
 * tail around an explicit marker, and `nextAction` reads the complete answer.
 *
 * `goalContinuations` holds the output of each goal-continuation turn that
 * ran after that answer, oldest first. Such a turn only continued the child's
 * goal (for example to confirm and complete it), so it never replaces the
 * answer. Each entry is the exact output of its `turn.completed` event, copied
 * whole together with the answer when all of them fit the bound.
 *
 * When they do not fit, the copy is the newest part instead, marked truncated:
 * `sequence` and `text` are that part (cut around a marker only if it alone
 * exceeds the bound), `omittedSequences` lists the earlier parts it leaves
 * out, `totalBytes` counts every part, and `nextAction` reads all of them from
 * the first.
 */
export const ChildTerminalResultFinalAnswer = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sequence: primitives.positiveInteger,
      text: primitives.string,
      truncated: primitives.boolean,
      totalBytes: primitives.nonnegativeInteger,
      goalContinuations: z
        .array(
          z
            .object({
              sequence: primitives.positiveInteger,
              text: primitives.nonEmptyString,
            })
            .passthrough(),
        )
        .min(1)
        .optional(),
      omittedSequences: z.array(primitives.positiveInteger).min(1).max(64).optional(),
      nextAction: z
        .object({
          tool: z.literal("session_events"),
          arguments: z
            .object({
              sessionId: primitives.uuid,
              view: z.literal("results"),
              after: primitives.nonnegativeInteger,
            })
            .passthrough(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough(),
);

export type ChildTerminalResultFinalAnswer = z.infer<typeof ChildTerminalResultFinalAnswer>;

/**
 * Every child answer event a final-answer copy reports on: the copied answer,
 * each copied goal continuation, and each earlier part a truncated copy omits.
 * A parent has consumed the result only once it received all of them whole.
 */
export function childTerminalResultFinalAnswerSequences(
  answer: Pick<
    ChildTerminalResultFinalAnswer,
    "sequence" | "goalContinuations" | "omittedSequences"
  >,
): number[] {
  return [
    answer.sequence,
    ...(answer.goalContinuations ?? []).map((part) => part.sequence),
    ...(answer.omittedSequences ?? []),
  ];
}

/** Head and tail of `output` around an omission marker, within `maxBytes`. */
function headTailWithinBytes(
  output: string,
  maxBytes: number,
  marker: (omittedBytes: number) => string,
): string {
  const totalBytes = utf8Bytes(output);
  // Reserve the widest marker first: the real omitted count never has more
  // digits than the total, so the result always fits the bound.
  const budget = maxBytes - utf8Bytes(marker(totalBytes));
  const head = utf8PrefixForResult(output, Math.floor(budget * 0.7));
  const tail = utf8SuffixForResult(output, budget - utf8Bytes(head));
  return `${head}${marker(totalBytes - utf8Bytes(head) - utf8Bytes(tail))}${tail}`;
}

/** Bounded, UTF-8 safe copy of one child's final answer for its parent. */
export function childTerminalResultFinalAnswer(input: {
  childSessionId: string;
  sequence: number;
  output: string;
}): ChildTerminalResultFinalAnswer {
  const totalBytes = utf8Bytes(input.output);
  if (totalBytes <= CHILD_TERMINAL_RESULT_FINAL_ANSWER_MAX_BYTES) {
    return { sequence: input.sequence, text: input.output, truncated: false, totalBytes };
  }
  return {
    sequence: input.sequence,
    text: headTailWithinBytes(
      input.output,
      CHILD_TERMINAL_RESULT_FINAL_ANSWER_MAX_BYTES,
      (omittedBytes) =>
        `\n\n[... ${omittedBytes} bytes of the final answer omitted here. Call finalAnswer.nextAction to read the complete answer. ...]\n\n`,
    ),
    truncated: true,
    totalBytes,
    nextAction: {
      tool: "session_events",
      arguments: { sessionId: input.childSessionId, view: "results", after: input.sequence - 1 },
    },
  };
}

/**
 * The child's answer followed by the output of each goal-continuation turn
 * that ran after it, oldest first. Without continuation output this is
 * `childTerminalResultFinalAnswer`. With it, the answer and every continuation
 * are copied whole when together they fit the bound. Otherwise the copy is
 * the newest continuation, marked truncated, with a leading note that earlier
 * output was omitted and `nextAction` reading every part from the answer: the
 * parent is never handed a cut answer or a dropped part as the whole result,
 * and it still receives at least the newest output.
 */
export function childTerminalResultFinalAnswerWithGoalContinuations(input: {
  childSessionId: string;
  sequence: number;
  output: string;
  goalContinuations: readonly { sequence: number; output: string }[];
}): ChildTerminalResultFinalAnswer {
  const goalContinuations = input.goalContinuations.filter(
    (continuation) => continuation.output.length > 0,
  );
  const newest = goalContinuations.at(-1);
  if (!newest) return childTerminalResultFinalAnswer(input);
  const totalBytes = utf8Bytes(input.output);
  const combinedBytes = goalContinuations.reduce(
    (sum, continuation) => sum + utf8Bytes(continuation.output),
    totalBytes,
  );
  if (combinedBytes <= CHILD_TERMINAL_RESULT_FINAL_ANSWER_MAX_BYTES) {
    return {
      sequence: input.sequence,
      text: input.output,
      truncated: false,
      totalBytes,
      goalContinuations: goalContinuations.map((continuation) => ({
        sequence: continuation.sequence,
        text: continuation.output,
      })),
    };
  }
  const earlier = [
    { sequence: input.sequence, output: input.output },
    ...goalContinuations.slice(0, -1),
  ];
  const lead = `[... ${combinedBytes - utf8Bytes(newest.output)} bytes of earlier output from this child (${earlier.length === 1 ? "1 turn" : `${earlier.length} turns`}) omitted here. Call finalAnswer.nextAction to read the complete result. ...]\n\n`;
  const budget = CHILD_TERMINAL_RESULT_FINAL_ANSWER_MAX_BYTES - utf8Bytes(lead);
  return {
    sequence: newest.sequence,
    text: `${lead}${
      utf8Bytes(newest.output) <= budget
        ? newest.output
        : headTailWithinBytes(
            newest.output,
            budget,
            (omittedBytes) =>
              `\n\n[... ${omittedBytes} bytes of this output omitted here. Call finalAnswer.nextAction to read the complete result. ...]\n\n`,
          )
    }`,
    truncated: true,
    totalBytes: combinedBytes,
    omittedSequences: earlier.map((part) => part.sequence),
    nextAction: {
      tool: "session_events",
      arguments: { sessionId: input.childSessionId, view: "results", after: input.sequence - 1 },
    },
  };
}

export const SessionSystemUpdatePayload = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [
    z
      .object({
        type: z.literal("scheduled_occurrence"),
        text: primitives.nonEmptyString,
        scheduledTaskId: primitives.uuid,
        scheduledTaskRunId: primitives.uuid,
        resources: z.array(ResourceRef).optional(),
        tools: z.array(ToolRef).optional(),
        /**
         * Connectors this occurrence runs without because every account a
         * person pinned for them can no longer be used.
         */
        unavailableConnectors: z.array(z.string().min(1).max(256)).max(128).optional(),
        /** Event runs only: the events that caused this run. */
        events: ScheduledOccurrenceEvents.optional(),
      })
      .passthrough(),
    z
      .object({
        type: z.literal("goal_continuation"),
        goalId: primitives.uuid,
        goalVersion: primitives.positiveInteger,
        prompt: primitives.nonEmptyString,
        reason: z.string().optional(),
      })
      .passthrough(),
    z
      .object({
        type: z.literal("agent_message"),
        text: primitives.nonEmptyString,
        operationId: primitives.uuid,
      })
      .passthrough(),
    z
      .object({
        type: z.literal("agent_steer_instruction"),
        instruction: primitives.nonEmptyString,
        operationId: primitives.uuid,
      })
      .passthrough(),
    z
      .object({
        type: z.literal("session_wait_timeout"),
        waitTurnId: primitives.uuid,
        deadlineAt: primitives.string.datetime({ offset: true }),
        reason: boundedUtf8String(2 * 1024),
        // Present when a person's message was answered after the wait began.
        answeredPerson: z
          .object({
            turnId: primitives.uuid,
            messageAt: primitives.string.datetime({ offset: true }),
            finishedAt: primitives.string.datetime({ offset: true }),
          })
          .optional(),
        // Present when the wait was a decision card nobody answered: what the
        // card said the agent goes on with (docs/decision-cards.md).
        decisionCard: z
          .object({
            cardId: primitives.uuid,
            key: primitives.nonEmptyString,
            revision: primitives.positiveInteger,
            pick: primitives.nonEmptyString,
            choiceId: primitives.nullableString,
          })
          .optional(),
        // Present when the wait was an email a person approves while the agent
        // goes on: their decision, then what became of the send
        // (docs/decision-cards.md, "Approvals and email").
        connectorAction: z
          .object({
            requestId: primitives.uuid,
            approvalId: primitives.nonEmptyString,
            toolName: primitives.nonEmptyString,
            state: z.enum(CONNECTOR_ACTION_UPDATE_STATES),
            /** The person changed the email before approving it. */
            edited: z.boolean(),
            /** The person's own words when they declined, or why it wasn't sent. */
            detail: boundedUtf8String(4 * 1024).optional(),
          })
          .optional(),
      })
      .passthrough(),
    z
      .object({
        type: z.literal("background_command_result"),
        commandId: primitives.uuid,
        state: z.enum(["exited", "lost"]),
        exitCode: z.number().int().nullable(),
        reason: boundedUtf8String(512),
        failure: z.lazy(() => SessionCommandFailure).optional(),
        outputLocator: z
          .object({
            eventType: z.literal("sandbox.command.output.delta"),
            commandId: primitives.uuid,
          })
          .strict(),
        /**
         * The start and end of the retained output as text, with a marker
         * naming any omitted middle and its command_read cursor. Absent on
         * results recorded before results carried output.
         */
        output: boundedUtf8String(16 * 1024).optional(),
        notice: z.string().optional(),
      })
      .passthrough(),
    z
      .object({
        type: z.literal("child_terminal_result"),
        childSessionId: primitives.uuid,
        status: z.enum(["idle", "failed", "cancelled"]),
        /** Optional so older rows and older producers remain valid. */
        finalAnswer: ChildTerminalResultFinalAnswer.optional(),
      })
      .passthrough(),
    MediaGenerationResult,
    ChildRequiresActionPayload,
    ChildRequiresActionResolvedPayload,
    ChildPausedPayload,
    ChildWaitingCapacityPayload,
    ChildProgressPayload,
    /**
     * The person answered Opengeni's approval card for a blocked secret use.
     * Names only, never values or subject ids.
     */
    z
      .object({
        type: z.literal("secret_use_approval_decided"),
        approvalId: z.string().uuid(),
        requestId: z.string().uuid(),
        decision: z.enum(["once", "session", "window", "deny"]),
        /** "Item › field" names the decision covers. */
        secrets: z.array(boundedUtf8String(512)).max(20),
        surface: boundedUtf8String(64),
        toolName: boundedUtf8String(200),
        destination: boundedUtf8String(500).nullable(),
      })
      .passthrough(),
    CapabilitySetupCompletedPayload,
  ]),
);

export type SessionSystemUpdatePayload = z.infer<typeof SessionSystemUpdatePayload>;

export const SessionSystemUpdateState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["pending", "delivered", "cancelled", "superseded", "failed"]),
);

export type SessionSystemUpdateState = z.infer<typeof SessionSystemUpdateState>;

export const SessionSystemUpdate = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    sessionId: primitives.uuid,
    kind: SessionSystemUpdateKind,
    classification: SystemUpdateClassification,
    sourceId: primitives.string,
    dedupeKey: primitives.string,
    summary: primitives.string,
    payload: SessionSystemUpdatePayload,
    lineage: z.record(primitives.string, z.unknown()),
    state: SessionSystemUpdateState,
    deliveredTurnId: primitives.nullableUuid,
    /**
     * The exact durable model-memory row containing the coalesced batch that
     * delivered this update. Null until claim; every member of one batch shares
     * the same id.
     */
    deliveredHistoryItemId: primitives.nullableUuid,
    deliveredAt: primitives.nullableString,
    createdAt: primitives.string,
  }),
);

export type SessionSystemUpdate = z.infer<typeof SessionSystemUpdate>;

/**
 * Bounded queue projection of a canonical pending machine input. Full payload,
 * lineage, and dedupe data remain in canonical storage and never inflate the
 * hot queue response.
 */
export const SessionPendingInputPreview = /* @__PURE__ */ defineSchema(() =>
  SessionSystemUpdate.pick({
    id: true,
    sessionId: true,
    kind: true,
    classification: true,
    sourceId: true,
    summary: true,
    createdAt: true,
  }),
);

export type SessionPendingInputPreview = z.infer<typeof SessionPendingInputPreview>;

export const SessionQueueSnapshot = /* @__PURE__ */ defineSchema(() =>
  z.object({
    version: primitives.nonnegativeInteger,
    effectiveControl: EffectiveSessionControl,
    /** Secret-safe personal MCP summaries frozen on the exact active turn. */
    activePersonalConnections: z.array(McpPersonalConnectionSummary).default([]),
    /**
     * True while the latest attempt is interrupted but has not durably proved
     * quiescence: no more inference, user-visible output, or workspace-persistence
     * authority. Temporal cancellation/terminalization is not that proof. This is
     * distinct from ordinary capacity queueing, remains accurate with an empty
     * visible queue, and is independent of Steer-row metadata or withdrawal.
     */
    stoppingPreviousAttempt: primitives.boolean,
    items: z.array(SessionTurn),
    /** Canonical bounded previews; never reconstructed from session events. */
    pendingInputs: z.array(SessionPendingInputPreview),
    /**
     * Exact members of the next bounded machine-input batch that will join an
     * already-waiting human/API prompt. Null means the next machine-input claim
     * is standalone. This is a projection of canonical rows, not queue state.
     */
    pendingInputAttachment: z
      .object({
        turnId: primitives.uuid,
        inputIds: z.array(primitives.uuid).min(1),
      })
      .nullable(),
  }),
);

export type SessionQueueSnapshot = z.infer<typeof SessionQueueSnapshot>;
