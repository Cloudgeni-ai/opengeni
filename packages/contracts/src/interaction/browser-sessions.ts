import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { RetainedArtifactReferenceSchema } from "../retained-output";
import {
  INTERACTION_MAX_CHANGED_NODES,
  INTERACTION_MAX_CLIPBOARD_BYTES,
  INTERACTION_MAX_DIAGNOSTIC_ENTRIES,
  INTERACTION_PROTOCOL_VERSION,
} from "./constants";
import { InteractionError } from "./errors";
import { BrowserFrameStreamAttachment, BrowserFrameStreamOptions } from "./frame-streams";
import {
  InteractionAssociation,
  InteractionControllerBinding,
  InteractionDiagnosticSummary,
  InteractionLifecycle,
  InteractionOperationState,
  InteractionPlacement,
  InteractionRect,
  InteractionSemanticDiff,
  InteractionSemanticSnapshot,
  boundedOpaqueId,
  boundedUrl,
  opaqueGeneration,
  sha256HexText,
} from "./primitives";

export const BrowserSessionCapabilities = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      semanticObservation: primitives.boolean,
      screenshots: primitives.boolean,
      liveFrames: primitives.boolean,
      humanInput: primitives.boolean,
      tabs: primitives.boolean,
      downloads: primitives.boolean,
      uploads: primitives.boolean,
      clipboard: primitives.boolean,
      permissions: primitives.boolean,
      diagnostics: primitives.boolean,
      rawCdp: primitives.boolean,
      linkedComputer: primitives.boolean,
      privateCheckpoint: primitives.boolean,
      identityPublication: primitives.boolean,
      parallelTargets: primitives.boolean,
    })
    .strict(),
);

export type BrowserSessionCapabilities = z.infer<typeof BrowserSessionCapabilities>;

export const BrowserStorageMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["private_profile", "ephemeral_context"]),
);

export type BrowserStorageMode = z.infer<typeof BrowserStorageMode>;

export const BrowserSession = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200),
      lifecycle: InteractionLifecycle,
      placement: InteractionPlacement,
      controller: InteractionControllerBinding.nullable(),
      driverId: boundedOpaqueId,
      engine: z.enum(["chromium", "chrome", "firefox", "webkit", "lightpanda", "external"]),
      engineVersion: z.string().min(1).max(256).nullable(),
      headless: primitives.boolean,
      /** How a headed managed browser shows on its machine, as its controller
       * launched it: "window" is a native window on the machine's screen,
       * "offscreen" is the same browser with no window (for example a managed
       * browser on a person's Mac). Absent when unknown, headless, remote or
       * the person's own Chrome. */
      display: z.enum(["window", "offscreen"]).optional(),
      identityId: primitives.nullableUuid,
      baseRevisionId: primitives.nullableUuid,
      networkRouteId: primitives.nullableUuid,
      linkedComputerSessionId: primitives.nullableUuid,
      capabilities: BrowserSessionCapabilities,
      associations: z.array(InteractionAssociation).max(1_000),
      createdBySubjectId: z.string().min(1).max(1_024),
      createdAt: primitives.string.datetime({ offset: true }),
      lastUsedAt: primitives.string.datetime({ offset: true }),
      failureCode: boundedOpaqueId.nullable(),
    })
    .strict(),
);

export type BrowserSession = z.infer<typeof BrowserSession>;

/** Controller-private, BrowserSession-scoped clipboard. This is deliberately
 * distinct from a ComputerSession/host OS clipboard so concurrent browsers do
 * not exchange ambient machine state. */
export const BrowserClipboard = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      text: primitives.string
        .max(INTERACTION_MAX_CLIPBOARD_BYTES)
        .refine(
          (value) => new TextEncoder().encode(value).byteLength <= INTERACTION_MAX_CLIPBOARD_BYTES,
          { message: "browser clipboard text exceeds its UTF-8 byte envelope" },
        ),
      source: z.enum(["empty", "write", "clear", "copy", "paste"]),
      sourceTargetId: boundedOpaqueId.nullable(),
      updatedAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict()
    .superRefine((clipboard, context) => {
      if (clipboard.revision === 0) {
        if (
          clipboard.text !== "" ||
          clipboard.source !== "empty" ||
          clipboard.sourceTargetId !== null ||
          clipboard.updatedAt !== null
        ) {
          context.addIssue({
            code: "custom",
            message: "initial browser clipboard state must be empty",
          });
        }
      } else if (clipboard.source === "empty" || clipboard.updatedAt === null) {
        context.addIssue({
          code: "custom",
          message: "updated browser clipboard state requires a source and timestamp",
        });
      }
    }),
);

export type BrowserClipboard = z.infer<typeof BrowserClipboard>;

export const BrowserTarget = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: boundedOpaqueId,
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetGeneration: opaqueGeneration,
      documentGeneration: opaqueGeneration.nullable(),
      kind: z.enum(["page", "popup", "background_page", "worker"]),
      title: z.string().max(4_096),
      url: boundedUrl,
      selected: primitives.boolean,
      attached: primitives.boolean,
      createdAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type BrowserTarget = z.infer<typeof BrowserTarget>;

export const BrowserDialog = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
      message: z.string().max(8_192),
      defaultPrompt: z.string().max(32_768),
      openedAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type BrowserDialog = z.infer<typeof BrowserDialog>;

export const BrowserObservation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      observationId: boundedOpaqueId,
      browserSessionId: primitives.uuid,
      target: BrowserTarget,
      frameId: opaqueGeneration.nullable(),
      semantic: z.union([InteractionSemanticSnapshot, InteractionSemanticDiff]).nullable(),
      screenshot: RetainedArtifactReferenceSchema.nullable(),
      viewport: z
        .object({
          width: primitives.positiveInteger,
          height: primitives.positiveInteger,
          visualWidth: z.number().positive(),
          visualHeight: z.number().positive(),
          deviceScaleFactor: z.number().positive(),
          maxTouchPoints: primitives.nonnegativeInteger,
        })
        .strict()
        .nullable()
        .optional(),
      focusedRef: boundedOpaqueId.nullable(),
      changedRegions: z.array(InteractionRect).max(INTERACTION_MAX_CHANGED_NODES),
      diagnostics: InteractionDiagnosticSummary,
      dialog: BrowserDialog.nullable(),
      observedAt: primitives.string.datetime({ offset: true }),
      /** A plain line about what happened to this tab that its page cannot
       * show, for example that a browser relaunch reloaded it. Given once,
       * and only to a caller that asked with
       * BROWSER_OBSERVATION_NOTICES_PARAMETER. */
      notice: z.string().min(1).max(1_024).optional(),
    })
    .strict(),
);

export type BrowserObservation = z.infer<typeof BrowserObservation>;

export const BrowserDiagnosticKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["console", "page_error", "failed_request", "download", "request"]),
);

export type BrowserDiagnosticKind = z.infer<typeof BrowserDiagnosticKind>;

export const BrowserDiagnosticEntry = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sequence: primitives.positiveInteger,
      kind: BrowserDiagnosticKind,
      level: z.enum(["debug", "info", "warning", "error"]).nullable(),
      message: z.string().max(8_192),
      url: boundedUrl.nullable(),
      method: z.string().min(1).max(32).nullable(),
      status: z.number().int().min(100).max(999).nullable(),
      filename: z.string().max(4_096).nullable(),
      occurredAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type BrowserDiagnosticEntry = z.infer<typeof BrowserDiagnosticEntry>;

export const BrowserDiagnosticBatch = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      targetGeneration: opaqueGeneration,
      entries: z.array(BrowserDiagnosticEntry).max(INTERACTION_MAX_DIAGNOSTIC_ENTRIES),
      cursor: primitives.nonnegativeInteger,
      truncated: primitives.boolean,
    })
    .strict(),
);

export type BrowserDiagnosticBatch = z.infer<typeof BrowserDiagnosticBatch>;

export const InteractionLifecycleOperationKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["create", "resume", "suspend", "end", "publish"]),
);

export type InteractionLifecycleOperationKind = z.infer<typeof InteractionLifecycleOperationKind>;

export const InteractionLifecycleOperationReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      resourceKind: z.enum(["browser_session", "computer_session"]),
      resourceId: primitives.uuid,
      kind: InteractionLifecycleOperationKind,
      state: InteractionOperationState,
      replayed: primitives.boolean,
      error: InteractionError.nullable(),
      createdAt: primitives.string.datetime({ offset: true }),
      dispatchedAt: primitives.string.datetime({ offset: true }).nullable(),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict()
    .superRefine((receipt, context) => {
      if (receipt.state === "completed" && (receipt.error !== null || receipt.settledAt === null)) {
        context.addIssue({
          code: "custom",
          message: "completed operation must settle without error",
        });
      }
      if (
        (receipt.state === "failed" || receipt.state === "outcome_unknown") &&
        (receipt.error === null || receipt.settledAt === null)
      ) {
        context.addIssue({
          code: "custom",
          message: "terminal operation error requires error and time",
        });
      }
      if (receipt.state === "dispatched" && receipt.dispatchedAt === null) {
        context.addIssue({
          code: "custom",
          message: "dispatched operation requires dispatch time",
        });
      }
    }),
);

export type InteractionLifecycleOperationReceipt = z.infer<
  typeof InteractionLifecycleOperationReceipt
>;

export const CreateBrowserSessionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      sessionId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200).optional(),
      initialUrl: boundedUrl.optional(),
      headless: primitives.boolean.default(true),
      storageMode: BrowserStorageMode.default("private_profile"),
      /** Managed engine choice. Attached Chrome continues to derive its engine
       * from the selected device rather than accepting an impersonated value. */
      engine: z.enum(["chromium", "lightpanda"]).default("chromium"),
      placement: InteractionPlacement.optional(),
      identityId: primitives.optionalUuid,
      baseRevisionId: primitives.optionalUuid,
      networkRouteId: primitives.optionalUuid,
      linkedComputerSessionId: primitives.optionalUuid,
    })
    .strict()
    .superRefine((value, context) => {
      if (
        value.storageMode === "ephemeral_context" &&
        (!value.headless ||
          value.engine !== "chromium" ||
          value.identityId ||
          value.baseRevisionId ||
          value.networkRouteId ||
          value.linkedComputerSessionId ||
          (value.placement && value.placement.kind !== "sandbox_group"))
      ) {
        context.addIssue({
          code: "custom",
          path: ["storageMode"],
          message:
            "ephemeral contexts require headless managed sandbox Chromium without identity, revision, route or Computer",
        });
      }
      if (value.baseRevisionId && !value.identityId) {
        context.addIssue({
          code: "custom",
          path: ["baseRevisionId"],
          message: "baseRevisionId requires identityId",
        });
      }
      if (value.linkedComputerSessionId && value.headless) {
        context.addIssue({
          code: "custom",
          path: ["linkedComputerSessionId"],
          message: "a linked computer requires a headed browser",
        });
      }
      if (value.engine === "lightpanda") {
        if (!value.headless) {
          context.addIssue({
            code: "custom",
            path: ["headless"],
            message: "Lightpanda is a headless semantic browser",
          });
        }
        if (value.identityId || value.baseRevisionId) {
          context.addIssue({
            code: "custom",
            path: ["identityId"],
            message: "Lightpanda does not support Chromium browser identities",
          });
        }
        if (value.networkRouteId) {
          context.addIssue({
            code: "custom",
            path: ["networkRouteId"],
            message: "Lightpanda network routes are not supported yet",
          });
        }
        if (value.linkedComputerSessionId) {
          context.addIssue({
            code: "custom",
            path: ["linkedComputerSessionId"],
            message: "Lightpanda has no linked desktop window",
          });
        }
      }
      if (value.placement?.kind === "attached_device") {
        if (value.engine !== "chromium") {
          context.addIssue({
            code: "custom",
            path: ["engine"],
            message: "attached browser placement uses the selected Chrome engine",
          });
        }
        if (value.headless) {
          context.addIssue({
            code: "custom",
            path: ["headless"],
            message: "attached browser placement is always headed",
          });
        }
        if (value.identityId || value.baseRevisionId) {
          context.addIssue({
            code: "custom",
            path: ["identityId"],
            message: "attached browser placement already has a live profile identity",
          });
        }
      }
      if (value.placement?.kind === "external_provider") {
        if (value.engine !== "chromium") {
          context.addIssue({
            code: "custom",
            path: ["engine"],
            message: "external browser providers use their Chromium-compatible engine",
          });
        }
        if (value.identityId || value.baseRevisionId) {
          context.addIssue({
            code: "custom",
            path: ["identityId"],
            message: "external browser providers do not yet support portable BrowserIdentity state",
          });
        }
        if (value.linkedComputerSessionId) {
          context.addIssue({
            code: "custom",
            path: ["linkedComputerSessionId"],
            message: "external browser providers cannot link a placement desktop",
          });
        }
      }
    }),
);

export type CreateBrowserSessionRequest = z.infer<typeof CreateBrowserSessionRequest>;

export const BrowserSessionListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      revision: primitives.nonnegativeInteger,
      sessions: z.array(BrowserSession).max(10_000),
    })
    .strict(),
);

export type BrowserSessionListResponse = z.infer<typeof BrowserSessionListResponse>;

export const BrowserSessionMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      session: BrowserSession,
      operation: InteractionLifecycleOperationReceipt,
      /** Set only by a create that launched the browser in this request: the
       * tabs and the opened tab's observation exactly as the controller
       * produced them, so a caller does not need two more reads. A replayed
       * or failed create omits it; read the targets and observe instead. */
      initialView: z
        .object({
          targets: z.array(BrowserTarget).max(10_000),
          observation: BrowserObservation,
          /** A plain line about how this browser was launched, for example
           * that it shares the machine's network. */
          notice: z.string().min(1).max(1_024).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
);

export type BrowserSessionMutationResponse = z.infer<typeof BrowserSessionMutationResponse>;

export const BrowserSessionLifecycleRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
    })
    .strict(),
);

export type BrowserSessionLifecycleRequest = z.infer<typeof BrowserSessionLifecycleRequest>;

/** Why a preserved working copy cannot be adopted as it is. */
export const BrowserWorkingCopyRefusal = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "unsupported_platform",
    "unsupported_browser",
    "browser_running",
    "working_copy_invalid",
    "receipt_not_adoptable",
    "authority_changed",
    "process_state_unknown",
    "adoption_not_needed",
    "adoption_unresolved",
  ]),
);

export type BrowserWorkingCopyRefusal = z.infer<typeof BrowserWorkingCopyRefusal>;

/** One adoption of a copied working directory, as its controller recorded it.
 * `adopted` is the only phase in which the browser runs from the copy; the
 * other terminal phases left the browser's own directory untouched or
 * restored, and every directory kept is listed for separate cleanup. */
export const BrowserWorkingCopyAdoption = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      manifestDigest: sha256HexText,
      phase: z.enum([
        "intent",
        "copied",
        "receipt",
        "source_preserved",
        "adopted",
        "interrupted",
        "failed",
        "collision",
        "reverting",
        "reverted",
      ]),
      failureCode: z.string().min(1).max(64).nullable(),
      retainedDirectories: z.array(z.string().min(1).max(256)).max(64),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type BrowserWorkingCopyAdoption = z.infer<typeof BrowserWorkingCopyAdoption>;

/** Evidence about a browser's preserved working copy after its controller
 * lost it, for example after the machine's disk was restored from a copy.
 * Machine evidence (receipt, profile identity, process proof, exact byte
 * digest) is kept separate from freshness, which is never proven: whoever
 * adopts the copy selects it as the browser's state. */
export const BrowserWorkingCopyInspection = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      adoptable: primitives.boolean,
      refusal: BrowserWorkingCopyRefusal.nullable(),
      /** Plain explanation of the state and the next action. */
      explanation: z.string().min(1).max(2_048),
      /** Exact digest of the bytes an adoption would take; pass it to adopt. */
      manifest: z
        .object({
          digest: sha256HexText,
          entries: primitives.nonnegativeInteger,
          bytes: primitives.nonnegativeInteger,
          /** Controller-owned derived entries left out of the copy (journal
           * shared-memory indexes and the per-launch launcher folder). */
          excluded: z.array(z.string().min(1).max(256)).max(16),
        })
        .strict()
        .nullable(),
      platformSupported: primitives.boolean,
      profileIdentityMatches: primitives.boolean,
      profileInUse: z.boolean().nullable(),
      receipt: z
        .object({
          operationId: primitives.uuid,
          intent: z.enum(["launch", "suspend", "retire", "adopt"]),
          state: z.string().min(1).max(64),
          directoryLaunchAllowed: primitives.boolean,
          authorityMatches: primitives.boolean,
          launchedFromCheckpoint: primitives.boolean,
          adoption: z
            .object({ operationId: primitives.uuid, manifestDigest: sha256HexText })
            .strict()
            .nullable(),
        })
        .strict()
        .nullable(),
      freshness: z
        .object({
          /** How recent the copy's contents are is not machine-proven. */
          status: z.literal("unknown"),
          /** When the browser's latest saved checkpoint was taken, if any. */
          latestCheckpointAt: primitives.string.datetime({ offset: true }).nullable(),
        })
        .strict(),
      activeAdoption: BrowserWorkingCopyAdoption.nullable(),
    })
    .strict(),
);

export type BrowserWorkingCopyInspection = z.infer<typeof BrowserWorkingCopyInspection>;

export const BrowserWorkingCopyAdoptionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      /** The manifest digest from an inspection of the exact bytes to adopt. */
      manifestDigest: sha256HexText,
    })
    .strict(),
);

export type BrowserWorkingCopyAdoptionRequest = z.infer<typeof BrowserWorkingCopyAdoptionRequest>;

export const BrowserWorkingCopyAdoptionResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** True while the controller is still running this adoption. */
      inFlight: primitives.boolean,
      /** Null when the controller has no record of the operation, which
       * proves it changed nothing there. */
      adoption: BrowserWorkingCopyAdoption.nullable(),
      explanation: z.string().min(1).max(2_048),
    })
    .strict(),
);

export type BrowserWorkingCopyAdoptionResponse = z.infer<typeof BrowserWorkingCopyAdoptionResponse>;

export const BrowserOpenTargetRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      url: boundedUrl.optional(),
    })
    .strict(),
);

export type BrowserOpenTargetRequest = z.infer<typeof BrowserOpenTargetRequest>;

export const BrowserTargetListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targets: z.array(BrowserTarget).max(10_000),
    })
    .strict(),
);

export type BrowserTargetListResponse = z.infer<typeof BrowserTargetListResponse>;

export const BrowserSessionAttachment = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      stream: BrowserFrameStreamAttachment,
      fencedInputBatches: z.literal(true).optional(),
      focusedInputObservations: z.literal(true).optional(),
      expiresAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type BrowserSessionAttachment = z.infer<typeof BrowserSessionAttachment>;

export const BrowserSessionAttachmentRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      targetId: boundedOpaqueId,
      expiresInSeconds: z.number().int().min(15).max(600).default(120),
      stream: BrowserFrameStreamOptions.optional(),
    })
    .strict(),
);

export type BrowserSessionAttachmentRequest = z.infer<typeof BrowserSessionAttachmentRequest>;

export const BrowserSessionHeartbeatResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      alive: z.literal(true),
    })
    .strict(),
);

export type BrowserSessionHeartbeatResponse = z.infer<typeof BrowserSessionHeartbeatResponse>;
