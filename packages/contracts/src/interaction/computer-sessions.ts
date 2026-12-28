import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { RetainedArtifactReferenceSchema } from "../retained-output";
import { InteractionLifecycleOperationReceipt } from "./browser-sessions";
import {
  INTERACTION_MAX_CHANGED_NODES,
  INTERACTION_MAX_CLIPBOARD_BYTES,
  INTERACTION_PROTOCOL_VERSION,
} from "./constants";
import { ComputerFrameStreamAttachment, InteractionFrameStreamOptions } from "./frame-streams";
import {
  InteractionAssociation,
  InteractionControllerBinding,
  InteractionLifecycle,
  InteractionPlacement,
  InteractionRect,
  InteractionSemanticDiff,
  InteractionSemanticSnapshot,
  boundedOpaqueId,
  opaqueGeneration,
} from "./primitives";

/** Controller-only display metadata. Never a routing or authorization identity. */
export const ComputerCursorIdentity = /* @__PURE__ */ defineSchema(() =>
  z.strictObject({
    label: z.string().min(1).max(200),
    avatarPng: z
      .string()
      .max(48 * 1024)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/u)
      .optional(),
  }),
);

export type ComputerCursorIdentity = z.infer<typeof ComputerCursorIdentity>;

export const ComputerSessionCapabilities = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      semanticObservation: primitives.boolean,
      appDiscovery: primitives.boolean,
      appLaunch: primitives.boolean,
      windowCapture: primitives.boolean,
      screenCapture: primitives.boolean,
      semanticActions: primitives.boolean,
      pointerInput: primitives.boolean,
      /** A causal count-2 click requires its exact confirmed first operation. */
      pointerClickContinuation: primitives.optionalBoolean,
      keyboardInput: primitives.boolean,
      clipboard: primitives.boolean,
      backgroundActions: primitives.boolean,
      /** Raw window input stays in the background. Absent means foreground-only. */
      backgroundInput: primitives.optionalBoolean,
      /** Accepts a ComputerActionBatch as one operation. */
      actionBatches: primitives.optionalBoolean,
      parallelApps: primitives.boolean,
      /** A focus action brings a target's window to the front. Absent means
       * not reported. */
      targetFocus: primitives.optionalBoolean,
    })
    .strict(),
);

export type ComputerSessionCapabilities = z.infer<typeof ComputerSessionCapabilities>;

/** A fresh bounded read of the native clipboard for the ComputerSession's
 * graphical seat. Physical ComputerSessions on the same login seat intentionally
 * observe the same OS clipboard; BrowserSession private clipboards never do. */
export const ComputerClipboard = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      text: primitives.string
        .max(INTERACTION_MAX_CLIPBOARD_BYTES)
        .refine(
          (value) => new TextEncoder().encode(value).byteLength <= INTERACTION_MAX_CLIPBOARD_BYTES,
          { message: "computer clipboard text exceeds its UTF-8 byte envelope" },
        )
        .nullable(),
      truncated: primitives.boolean,
      observedAt: primitives.string.datetime({ offset: true }),
    })
    .strict()
    .superRefine((clipboard, context) => {
      if (clipboard.text === null && clipboard.truncated) {
        context.addIssue({
          code: "custom",
          path: ["truncated"],
          message: "an unavailable computer clipboard value cannot be truncated",
        });
      }
    }),
);

export type ComputerClipboard = z.infer<typeof ComputerClipboard>;

export const ComputerSession = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200),
      lifecycle: InteractionLifecycle,
      placement: InteractionPlacement,
      controller: InteractionControllerBinding.nullable(),
      platform: z.enum(["linux", "macos", "windows"]).nullable(),
      adapter: boundedOpaqueId.nullable(),
      seatId: boundedOpaqueId.nullable(),
      displayId: boundedOpaqueId.nullable(),
      capabilities: ComputerSessionCapabilities.nullable(),
      associations: z.array(InteractionAssociation).max(1_000),
      createdBySubjectId: z.string().min(1).max(1_024),
      createdAt: primitives.string.datetime({ offset: true }),
      lastUsedAt: primitives.string.datetime({ offset: true }),
      failureCode: boundedOpaqueId.nullable(),
    })
    .strict()
    .superRefine((session, context) => {
      const nativeBinding = [
        session.platform,
        session.adapter,
        session.seatId,
        session.displayId,
        session.capabilities,
      ];
      const populated = nativeBinding.filter((value) => value !== null).length;
      if (populated !== 0 && populated !== nativeBinding.length) {
        context.addIssue({
          code: "custom",
          message: "ComputerSession native binding must be absent or complete",
        });
      }
      if (session.lifecycle === "active" && (session.controller === null || populated === 0)) {
        context.addIssue({
          code: "custom",
          message: "active ComputerSession requires controller and native bindings",
        });
      }
    }),
);

export type ComputerSession = z.infer<typeof ComputerSession>;

export const ComputerTarget = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: boundedOpaqueId,
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetGeneration: opaqueGeneration,
      kind: z.enum(["app", "window", "screen"]),
      applicationId: z.string().max(1_024).nullable(),
      processId: z.number().int().positive().nullable(),
      title: z.string().max(4_096),
      bounds: InteractionRect.nullable(),
      focused: primitives.boolean,
      /** Present on a window the platform cannot capture or read while it is
       * off screen (macOS: on another Space, such as a full-screen app). A
       * minimized window or a hidden app's window is not marked: reading it
       * brings it back on screen behind the person's front window. */
      offScreen: z.literal(true).optional(),
      /** Present on the target this computer was last observed or acted on
       * in, which a call that omits targetId works in. */
      current: z.literal(true).optional(),
      /** Present when someone other than Opengeni (a person, or other
       * software) used this computer's keyboard, mouse or trackpad within the
       * last minute, as of the listing or observation that carries it: how
       * many whole seconds before it. Input Opengeni's computer sessions on
       * this computer send does not count. A listing marks every target
       * alike. */
      personInputSecondsAgo: z.number().int().min(0).max(60).optional(),
    })
    .strict(),
);

export type ComputerTarget = z.infer<typeof ComputerTarget>;

export const ComputerObservation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      observationId: boundedOpaqueId,
      computerSessionId: primitives.uuid,
      target: ComputerTarget,
      frameId: opaqueGeneration.nullable(),
      semantic: z.union([InteractionSemanticSnapshot, InteractionSemanticDiff]).nullable(),
      screenshot: RetainedArtifactReferenceSchema.nullable(),
      focusedRef: boundedOpaqueId.nullable(),
      changedRegions: z.array(InteractionRect).max(INTERACTION_MAX_CHANGED_NODES),
      observedAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type ComputerObservation = z.infer<typeof ComputerObservation>;

/** Public ComputerSession creation request. Placement chooses the concrete
 * platform adapter and allocates its default physical or isolated virtual seat;
 * callers may discover and reuse an existing ComputerSession instead. */
export const CreateComputerSessionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      sessionId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200).optional(),
      placement: InteractionPlacement.optional(),
    })
    .strict(),
);

export type CreateComputerSessionRequest = z.infer<typeof CreateComputerSessionRequest>;

export const ComputerSessionListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      revision: primitives.nonnegativeInteger,
      sessions: z.array(ComputerSession).max(10_000),
    })
    .strict(),
);

export type ComputerSessionListResponse = z.infer<typeof ComputerSessionListResponse>;

export const ComputerSessionMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      session: ComputerSession,
      operation: InteractionLifecycleOperationReceipt,
    })
    .strict(),
);

export type ComputerSessionMutationResponse = z.infer<typeof ComputerSessionMutationResponse>;

export const ComputerSessionLifecycleRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
    })
    .strict(),
);

export type ComputerSessionLifecycleRequest = z.infer<typeof ComputerSessionLifecycleRequest>;

export const ComputerTargetListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targets: z.array(ComputerTarget).max(10_000),
    })
    .strict(),
);

export type ComputerTargetListResponse = z.infer<typeof ComputerTargetListResponse>;

export const ComputerFrameStreamOptions = InteractionFrameStreamOptions;

export type ComputerFrameStreamOptions = z.infer<typeof ComputerFrameStreamOptions>;

export const ComputerSessionAttachment = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      // Viewer posture only. Canonical actions still require live source authority.
      // Older API responses omit it; their existing action authorization remains.
      inputAllowed: primitives.optionalBoolean,
      stream: ComputerFrameStreamAttachment,
      expiresAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type ComputerSessionAttachment = z.infer<typeof ComputerSessionAttachment>;

/** Caller-specific human input posture, independent of media/native capability.
 * It is a current-controller hint; every action still reauthorizes. */
export const ComputerSessionInputPosture = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      inputAllowed: primitives.boolean,
    })
    .strict(),
);

export type ComputerSessionInputPosture = z.infer<typeof ComputerSessionInputPosture>;

export const ComputerSessionAttachmentRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      targetId: boundedOpaqueId,
      expiresInSeconds: z.number().int().min(15).max(600).default(120),
      stream: ComputerFrameStreamOptions.optional(),
    })
    .strict(),
);

export type ComputerSessionAttachmentRequest = z.infer<typeof ComputerSessionAttachmentRequest>;

export const ComputerSessionHeartbeatResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      alive: z.literal(true),
    })
    .strict(),
);

export type ComputerSessionHeartbeatResponse = z.infer<typeof ComputerSessionHeartbeatResponse>;
