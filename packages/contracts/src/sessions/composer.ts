import { z } from "zod";
import * as primitives from "../primitives";
import {
  PersonalResourceAttachmentIntent,
  SessionVisibility,
  requireEstablishedPersonalResourceEpoch,
} from "../access/user-resources";
import { AgentConfigRequest } from "../agent-config/config";
import { AgentLearningOverrides } from "../agent-learning";
import { McpConnectionAccountSelections } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { ResourceRef } from "../files/resources";
import { GoalSpec } from "../goals/goals";
import { WorkspaceDefaultExecutionTarget } from "../machines/default-target";
import { LatencyMode } from "../models/latency";
import { Permission } from "../permissions";
import { ReasoningEffort } from "../reasoning-effort";
import { SandboxBackend } from "../sandbox/backends";
import { FirstPartyMcpToolName } from "../tools/first-party-tools";
import { SessionExcludedMcpServerIds, ToolRef } from "../tools/tool-refs";
import { SessionOperationKey } from "./control";
import { SessionMcpCredentialUpdateInput } from "./mcp-servers";
import { MessageDictationRecordingIds, MessageTimeZone } from "./model-context";
import { DraftTimelineAnnotations } from "./timeline-annotations";

/** The server-owned destination of an accepted human prompt at admission time. */
export const SessionPromptRouting = /* @__PURE__ */ defineSchema(() =>
  z.enum(["accepted_for_execution", "queued_for_execution", "accepted_for_steering"]),
);

export type SessionPromptRouting = z.infer<typeof SessionPromptRouting>;

export const ComposerDraft = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revision: primitives.nonnegativeInteger,
    text: primitives.string,
    annotations: DraftTimelineAnnotations.default([]),
    resources: z.array(ResourceRef),
    model: primitives.nonEmptyString,
    reasoningEffort: ReasoningEffort,
    latencyMode: LatencyMode,
    /**
     * True when the draft has no model choice of its own: `model`,
     * `reasoningEffort` and `latencyMode` are then the chat's current settings
     * and follow every later change to them (for example by the agent). A
     * client sends a model with this draft only after the person picks one.
     * Servers from before this field send no value, which reads as false.
     */
    policyFollowsSession: primitives.boolean.default(false),
    sourceTurnId: primitives.nullableUuid,
    sourceTurnVersion: z.number().int().positive().nullable(),
    updatedAt: primitives.nullableString,
  }),
);

export type ComposerDraft = z.infer<typeof ComposerDraft>;

export const MoveSessionQueueItemRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    clientEventId: SessionOperationKey,
    expectedQueueVersion: primitives.nonnegativeInteger,
    beforeTurnId: primitives.nullableUuid,
  }),
);

export type MoveSessionQueueItemRequest = z.infer<typeof MoveSessionQueueItemRequest>;

export const EditSessionQueueItemRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    clientEventId: SessionOperationKey,
    expectedTurnVersion: primitives.positiveInteger,
    expectedDraftRevision: primitives.nonnegativeInteger,
    replaceDraft: primitives.boolean,
  }),
);

export type EditSessionQueueItemRequest = z.infer<typeof EditSessionQueueItemRequest>;

export const SteerSessionQueueItemRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    clientEventId: SessionOperationKey,
    expectedTurnVersion: primitives.positiveInteger,
    controlEtag: z.string().min(1).optional(),
    /**
     * Interrupt the running turn now, cutting off its current step, instead
     * of handing over at its next model step (the default). Also turns an
     * already-waiting Steer into an immediate one.
     */
    interrupt: primitives.optionalBoolean,
    /**
     * Other waiting prompts to Steer with this one. All of them keep their
     * queue order and reach the agent together, with no extra interruption.
     * Prompts that already left the queue (this one included) or wait for a
     * personal machine's owner are skipped; a changed one refuses the command.
     */
    together: z
      .array(
        z.object({
          turnId: primitives.uuid,
          expectedTurnVersion: primitives.positiveInteger,
        }),
      )
      .max(200)
      .optional(),
  }),
);

export type SteerSessionQueueItemRequest = z.infer<typeof SteerSessionQueueItemRequest>;

export const DeleteSessionQueueItemRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    clientEventId: SessionOperationKey,
    expectedTurnVersion: primitives.positiveInteger,
    reason: z.string().min(1).optional(),
  }),
);

export type DeleteSessionQueueItemRequest = z.infer<typeof DeleteSessionQueueItemRequest>;

/** A composer policy is sent whole (the person's pick) or not at all (follow the chat). */
function refineWholeComposerPolicy(
  value: { model?: unknown; reasoningEffort?: unknown; latencyMode?: unknown },
  context: z.RefinementCtx,
): void {
  const present = [value.model, value.reasoningEffort, value.latencyMode].filter(
    (field) => field !== undefined,
  ).length;
  if (present === 0 || present === 3) return;
  context.addIssue({
    code: "custom",
    message: "Send model, reasoningEffort and latencyMode together, or none of them",
    path: ["model"],
  });
}

export const SaveComposerDraftRequest = /* @__PURE__ */ defineSchema(() =>
  ComposerDraft.pick({
    text: true,
    annotations: true,
    resources: true,
    model: true,
    reasoningEffort: true,
    latencyMode: true,
  })
    // Omit all three to keep (or return) the draft to the chat's own
    // settings; send them when the person picked a model in the composer.
    .partial({ model: true, reasoningEffort: true, latencyMode: true })
    .extend({ expectedRevision: primitives.nonnegativeInteger })
    .superRefine(refineWholeComposerPolicy),
);

export type SaveComposerDraftRequest = z.infer<typeof SaveComposerDraftRequest>;

/**
 * How a person's message reaches the agent. `send` starts a turn when nothing
 * runs and otherwise waits behind the current one. `steer` has the current
 * turn read it at its next step. `steer_or_send` lets the server decide,
 * atomically with the session's turn state: it steers when a turn is running
 * (or accepted and about to start), and otherwise sends, so a message reaches
 * a running turn however stale the sender's view of the session is. A paused
 * chat keeps it waiting, as a Send. The accepted event records which one the
 * server chose (`delivery` and `routing`).
 */
export const SessionPromptDelivery = /* @__PURE__ */ defineSchema(() =>
  z.enum(["send", "steer", "steer_or_send"]),
);

export type SessionPromptDelivery = z.infer<typeof SessionPromptDelivery>;

/**
 * Deliveries the Steer route accepts. Besides Steer's own two, `add_or_send`
 * adds the message to the running turn without replacing it: the message is
 * accepted as an ordinary queued Send (same permission, same receipt action)
 * that the running turn reads at its next model step, after the step in
 * flight finishes. The running turn keeps going, with its pending approvals
 * and questions untouched. The response's `turn` is the message's own turn:
 * when the running turn reads it, that turn ends `superseded` with
 * `targetTurnId` naming the running turn (and `metadata.delivery: "add"`,
 * `metadata.addToTurnId`); when the running turn ends first, the message runs
 * as its own next turn, exactly like a Send. With no running turn, or when
 * the running turn was started by someone else or with other settings,
 * resources or authority, it is an ordinary Send. It never steers, resumes a
 * paused chat or takes over a wait.
 */
export const SteerSessionMessageDelivery = /* @__PURE__ */ defineSchema(() =>
  z.enum(["steer", "steer_or_send", "add_or_send"]),
);

export type SteerSessionMessageDelivery = z.infer<typeof SteerSessionMessageDelivery>;

/**
 * Submit one exact established-session draft. Content is repeated only as an
 * integrity fence for outcome-unknown idempotent replay; the matching durable
 * draft revision remains authoritative and is atomically rotated on acceptance.
 */
export const SubmitComposerDraftRequest = /* @__PURE__ */ defineSchema(() =>
  z.preprocess(
    (input) =>
      input && typeof input === "object" && Object.hasOwn(input, "selectedHostMcpDelegations")
        ? null
        : input,
    ComposerDraft.pick({
      text: true,
      annotations: true,
      resources: true,
      model: true,
      reasoningEffort: true,
      latencyMode: true,
    })
      // A draft that follows the chat's settings is submitted without them.
      .partial({ model: true, reasoningEffort: true, latencyMode: true })
      .extend({
        // The draft revision this message was composed from. The message is
        // never refused over the draft; once it is accepted the draft is
        // cleared only while it is still at this revision or holds exactly what
        // was sent. At this revision a withdrawn queued message is replaced.
        // 0 means the sender saw no saved draft.
        expectedDraftRevision: primitives.nonnegativeInteger,
        clientEventId: SessionOperationKey,
        delivery: SessionPromptDelivery,
        controlEtag: z.string().min(1).optional(),
        modelContext: primitives.string.trim().min(1).max(32768).optional(),
        // The sender's IANA time zone; the model sees the message's local time.
        timeZone: MessageTimeZone.optional(),
        dictationRecordingIds: MessageDictationRecordingIds.optional(),
        mcpCredentialUpdates: z.array(SessionMcpCredentialUpdateInput).optional(),
        connectionAuthorities: z.never().optional(),
        connectionAccounts: McpConnectionAccountSelections.default([]),

        personalResourceAttachment: PersonalResourceAttachmentIntent.optional(),
      })
      .superRefine(requireEstablishedPersonalResourceEpoch)
      .superRefine(refineWholeComposerPolicy),
  ),
);

export type SubmitComposerDraftRequest = z.infer<typeof SubmitComposerDraftRequest>;

/**
 * Create-only options saved with an actor's private pre-session draft. This is
 * deliberately narrower than CreateSessionRequest: idempotency/event keys and
 * credential-bearing MCP server inputs are per-attempt data, never draft state.
 */
export const NewSessionDraftOptions = z.object({
  agentLearning: AgentLearningOverrides.optional(),
  excludedMcpServerIds: SessionExcludedMcpServerIds.optional(),
  visibility: SessionVisibility.optional(),
  sandboxBackend: SandboxBackend.optional(),
  targetSandboxId: primitives.optionalUuid,
  workingDir: z.string().min(1).optional(),
  rigId: primitives.optionalUuid,
  goal: GoalSpec.optional(),
  firstPartyMcpPermissions: z.array(Permission).optional(),
  firstPartyMcpTools: z.array(FirstPartyMcpToolName).optional(),
  agent: AgentConfigRequest.optional(),
});

export type NewSessionDraftOptions = z.infer<typeof NewSessionDraftOptions>;

/**
 * Actor-private successful-create history for the new-session composer. Project
 * entries and their machine entries are MRU ordered. A null target means the
 * managed sandbox; a null working directory means the machine's launch root.
 */
export const NewSessionSelectionHistory = /* @__PURE__ */ defineSchema(() =>
  z.object({
    projects: z
      .array(
        z.object({
          channelId: primitives.nullableUuid,
          targetSandboxId: primitives.nullableUuid,
          machines: z
            .array(
              z.object({
                sandboxId: primitives.uuid,
                workingDir: z.string().min(1).max(4096).nullable(),
              }),
            )
            .max(20),
        }),
      )
      .max(50),
  }),
);

export type NewSessionSelectionHistory = z.infer<typeof NewSessionSelectionHistory>;

/** Actor-private, server-authoritative composer state before a session exists. */
export const NewSessionDraft = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revision: primitives.nonnegativeInteger,
    text: primitives.string,
    resources: z.array(ResourceRef),
    tools: z.array(ToolRef),
    /** False means the workspace-default MCP policy is still inherited. */
    toolsProvided: primitives.boolean.default(false),
    model: primitives.nonEmptyString,
    reasoningEffort: ReasoningEffort,
    latencyMode: LatencyMode,
    /**
     * True when the person chose this model policy (model, reasoning, latency).
     * False means it follows the resolved default for new chats, so a later
     * subscription or credit purchase can replace it. Absent on a save from an
     * older client; the server then treats a draft that names the deployment
     * default as following the default and any other model as chosen.
     */
    modelProvided: primitives.optionalBoolean,
    /** Absent on legacy drafts; null is explicit provenance for the Default project. */
    selectedProjectChannelId: z.string().uuid().nullable().optional(),
    options: NewSessionDraftOptions,
    selectionHistory: NewSessionSelectionHistory.default({ projects: [] }),
    /**
     * Read-only: the caller's own default placement for new chats here ("Your
     * default machine") when it is usable now. A fresh form starts on it ahead
     * of the workspace default. Never saved with the draft.
     */
    memberDefaultExecutionTarget: WorkspaceDefaultExecutionTarget.nullable().optional(),
    updatedAt: primitives.nullableString,
  }),
);

export type NewSessionDraft = z.infer<typeof NewSessionDraft>;

export const SaveNewSessionDraftRequest = /* @__PURE__ */ defineSchema(() =>
  NewSessionDraft.pick({
    text: true,
    resources: true,
    tools: true,
    toolsProvided: true,
    model: true,
    reasoningEffort: true,
    latencyMode: true,
    modelProvided: true,
    selectedProjectChannelId: true,
    options: true,
  }).extend({ expectedRevision: primitives.nonnegativeInteger }),
);

export type SaveNewSessionDraftRequest = z.infer<typeof SaveNewSessionDraftRequest>;
