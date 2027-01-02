import { z } from "zod";
import * as primitives from "../primitives";
import {
  PersonalResourceAttachmentIntent,
  requireEstablishedPersonalResourceEpoch,
} from "../access/user-resources";
import { McpConnectionAccountSelections } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { ToolReviewEdits } from "../tool-review-edits";
import { ResourceRef } from "../files/resources";
import { McpElicitationContent } from "../mcp-elicitation";
import { LatencyMode } from "../models/latency";
import { ReasoningEffort } from "../reasoning-effort";
import { ComposerDraft, SessionPromptRouting, SteerSessionMessageDelivery } from "./composer";
import { SessionCommandReceipt, SessionOperationKey } from "./control";
import { SessionEvent } from "./events";
import { HumanInputSecretAnswer, SubmitHumanInputResponseRequest } from "./human-input";
import { SessionMcpCredentialUpdateInput } from "./mcp-servers";
import { MessageDictationRecordingIds, MessageTimeZone } from "./model-context";
import { SESSION_OPERATION_KEY_MAX_CHARS } from "./tenancy";
import { SubmittedTimelineAnnotations } from "./timeline-annotations";
import { SessionTurn } from "./turns";

function requireMessageTextOrAnnotations(
  value: { text: string; annotations: readonly unknown[] },
  ctx: z.RefinementCtx,
): void {
  if (value.text.length === 0 && value.annotations.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["text"],
      message: "message text or annotations are required",
    });
  }
}

export const SessionUserMessagePayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      text: primitives.string.default(""),
      annotations: SubmittedTimelineAnnotations.default([]),
      // Model-visible application context attached to this exact user message.
      // It is retained in full event/history data but omitted by standard UI.
      modelContext: primitives.string.trim().min(1).max(32768).optional(),
      // The sender's IANA time zone; the model sees the message's local time.
      timeZone: MessageTimeZone.optional(),
      resources: z.array(ResourceRef).default([]),
      model: z.string().min(1).optional(),
      reasoningEffort: ReasoningEffort.optional(),
      latencyMode: LatencyMode.optional(),
      controlEtag: z.string().min(1).optional(),
      expectedDraftRevision: z.number().int().nonnegative().optional(),
      dictationRecordingIds: MessageDictationRecordingIds.optional(),
      // Header-value rotation only. URL/name/tool settings are immutable after
      // session create; persisted events expose metadata, never header values.
      mcpCredentialUpdates: z.array(SessionMcpCredentialUpdateInput).optional(),
      /** Optional choices among the authenticated sender’s own accounts. */
      connectionAuthorities: z.never().optional(),
      connectionAccounts: McpConnectionAccountSelections.default([]),
      personalResourceAttachment: PersonalResourceAttachmentIntent.optional(),
    })
    .strict()
    .superRefine(requireMessageTextOrAnnotations)
    .superRefine(requireEstablishedPersonalResourceEpoch),
);

export type SessionUserMessagePayload = z.infer<typeof SessionUserMessagePayload>;

export const ClientSessionEvent = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("user.message"),
      clientEventId: SessionOperationKey.optional(),
      payload: SessionUserMessagePayload,
    }),
    z.object({
      type: z.literal("user.approvalDecision"),
      clientEventId: SessionOperationKey.optional(),
      payload: z.object({
        approvalId: primitives.nonEmptyString.max(SESSION_OPERATION_KEY_MAX_CHARS),
        decision: z.enum(["approve", "reject"]),
        message: z.string().optional(),
        /**
         * Answers to an approval's `elicitation` questions, keyed by request
         * id. Checked against each form; omitted fields take the server's
         * defaults, so a form without required fields needs no content.
         */
        content: McpElicitationContent.optional(),
        /**
         * The `elicitation.round` this decision answers. Required to approve
         * an approval with `elicitation`, so an approval sent for an earlier
         * question (or by a surface that never showed it) cannot answer the
         * server's current one.
         */
        elicitationRound: z.number().int().positive().optional(),
        /**
         * The person's own version of an action whose review has `editable`,
         * only with `approve`: exactly it runs. Refused for an older
         * `actionDigest`, another field, or a decision a person didn't press.
         */
        edits: ToolReviewEdits.optional(),
        /**
         * Short facts the app showed on the card the person answered ("Who:
         * Anna Berg"). History names the first beside the answer, or the one
         * that tells two alike answers apart, and only where the server
         * recorded no facts itself.
         * They are the sending app's words: never checked, never shown to the
         * model, and they change nothing about what was decided. Everyone who
         * can read the chat can read them.
         */
        shownFacts: z
          .array(
            z
              .object({
                label: z.string().trim().min(1).max(64),
                value: z.string().trim().min(1).max(256),
              })
              .strict(),
          )
          .max(12)
          .optional(),
        // Write-only header rotation committed with the response before resume.
        mcpCredentialUpdates: z.array(SessionMcpCredentialUpdateInput).optional(),
      }),
    }),
    z.object({
      type: z.literal("user.humanInputResponse"),
      clientEventId: SessionOperationKey.optional(),
      payload: z.object({
        requestId: primitives.uuid,
        response: SubmitHumanInputResponseRequest,
        // Write-only header rotation committed with the response before resume.
        mcpCredentialUpdates: z.array(SessionMcpCredentialUpdateInput).optional(),
        // Write-only secret values committed to vaults with the response.
        secretAnswers: z.array(HumanInputSecretAnswer).max(20).optional(),
      }),
    }),
  ]),
);

export type ClientSessionEvent = z.infer<typeof ClientSessionEvent>;

export const SteerSessionMessageRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      text: primitives.string.default(""),
      annotations: SubmittedTimelineAnnotations.default([]),
      // Same model-visible message context as a queued user.message.
      modelContext: primitives.string.trim().min(1).max(32768).optional(),
      // The sender's IANA time zone, as on a queued user.message.
      timeZone: MessageTimeZone.optional(),
      dictationRecordingIds: MessageDictationRecordingIds.optional(),
      resources: z.array(ResourceRef).default([]),
      model: z.string().min(1).optional(),
      reasoningEffort: ReasoningEffort.optional(),
      latencyMode: LatencyMode.optional(),
      clientEventId: SessionOperationKey.optional(),
      controlEtag: z.string().min(1).optional(),
      expectedDraftRevision: z.number().int().nonnegative().optional(),
      mcpCredentialUpdates: z.array(SessionMcpCredentialUpdateInput).optional(),
      /** Optional choices among the authenticated sender’s own accounts. */
      connectionAuthorities: z.never().optional(),
      connectionAccounts: McpConnectionAccountSelections.default([]),
      personalResourceAttachment: PersonalResourceAttachmentIntent.optional(),
      /**
       * `steer` (absent) always steers. `steer_or_send` steers only while a
       * turn runs or is about to start, and otherwise sends; see
       * `SessionPromptDelivery`. `add_or_send` adds the message to the
       * running turn without replacing it, and otherwise sends; see
       * `SteerSessionMessageDelivery`.
       */
      delivery: SteerSessionMessageDelivery.optional(),
    })
    .strict()
    .superRefine(requireMessageTextOrAnnotations)
    .superRefine(requireEstablishedPersonalResourceEpoch),
);

export type SteerSessionMessageRequest = z.infer<typeof SteerSessionMessageRequest>;

export const SubmitComposerDraftResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accepted: SessionEvent,
    turn: SessionTurn,
    draft: ComposerDraft,
    receipt: SessionCommandReceipt,
    routing: SessionPromptRouting,
    interruptionCount: primitives.nonnegativeInteger,
    /** As on `SteerSessionMessageResponse`. Older servers omit it. */
    waitsForMachineOwner: primitives.boolean.optional(),
    replay: primitives.boolean,
  }),
);

export type SubmitComposerDraftResponse = z.infer<typeof SubmitComposerDraftResponse>;

export const SessionBusMessage = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    events: z.array(SessionEvent).min(1),
  }),
);

export type SessionBusMessage = z.infer<typeof SessionBusMessage>;
