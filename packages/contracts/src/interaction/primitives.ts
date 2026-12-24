import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { INTERACTION_MAX_CHANGED_NODES, INTERACTION_MAX_SEMANTIC_NODES } from "./constants";

export const opaqueGeneration = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
);

// Native bridge generations use unpadded base64url; both - and _ can lead.
// Keep the bytes unchanged: generation equality fences old connections.
export const attachedBridgeGeneration = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9_-][A-Za-z0-9._:-]*$/u),
);

export const boundedOpaqueId = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^\u0000-\u001f\u007f]+$/u),
);

export const boundedUrl = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(16_384)
    .refine(
      (value) => {
        try {
          return new URL(value).href.length > 0;
        } catch {
          return false;
        }
      },
      { message: "URL must be absolute" },
    ),
);

export const boundedHttpUrl = /* @__PURE__ */ defineSchema(() =>
  boundedUrl.refine(
    (value) => {
      // Zod runs this check even when `boundedUrl` already refused the value.
      try {
        const url = new URL(value);
        return (
          (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
        );
      } catch {
        return false;
      }
    },
    { message: "URL must use HTTP(S) and cannot contain credentials" },
  ),
);

export const canonicalWebOrigin = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(2_048)
    .refine(
      (value) => {
        try {
          const url = new URL(value);
          return (
            (url.protocol === "http:" || url.protocol === "https:") &&
            !url.username &&
            !url.password &&
            value === url.origin
          );
        } catch {
          return false;
        }
      },
      { message: "origin must be a canonical HTTP(S) origin" },
    ),
);

export const sha256HexText = /* @__PURE__ */ defineSchema(() =>
  primitives.string.regex(/^[0-9a-f]{64}$/u),
);

export const InteractionPlacement = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("sandbox_group"),
        sandboxGroupId: primitives.uuid,
      })
      .strict(),
    z
      .object({
        kind: z.literal("connected_machine"),
        sandboxId: primitives.uuid,
      })
      .strict(),
    z
      .object({
        kind: z.literal("attached_device"),
        deviceId: primitives.uuid,
      })
      .strict(),
    z
      .object({
        kind: z.literal("external_provider"),
        providerId: boundedOpaqueId,
        placementId: boundedOpaqueId,
      })
      .strict(),
  ]),
);

export type InteractionPlacement = z.infer<typeof InteractionPlacement>;

export const InteractionControllerBinding = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      controllerId: boundedOpaqueId,
      controllerGeneration: opaqueGeneration,
      placementInstanceId: boundedOpaqueId,
    })
    .strict(),
);

export type InteractionControllerBinding = z.infer<typeof InteractionControllerBinding>;

export const InteractionAssociation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sessionId: primitives.uuid,
      turnId: primitives.nullableUuid,
      attemptId: primitives.nullableUuid,
      relationship: z.enum(["created", "using", "observing", "related"]),
      actorSubjectId: z.string().min(1).max(1_024),
      lastUsedAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type InteractionAssociation = z.infer<typeof InteractionAssociation>;

export const InteractionActor = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.enum(["agent", "human", "system"]),
      subjectId: z.string().min(1).max(1_024),
      sessionId: primitives.optionalUuid,
      turnId: primitives.optionalUuid,
      attemptId: primitives.optionalUuid,
      executionGeneration: z.number().int().positive().optional(),
    })
    .strict()
    .superRefine((actor, context) => {
      const attemptFields = [actor.turnId, actor.attemptId, actor.executionGeneration];
      const attemptFieldCount = attemptFields.filter((value) => value !== undefined).length;
      if (attemptFieldCount !== 0 && (attemptFieldCount !== 3 || actor.sessionId === undefined)) {
        context.addIssue({
          code: "custom",
          message:
            "turnId, attemptId, executionGeneration, and sessionId must be supplied together",
        });
      }
    }),
);

export type InteractionActor = z.infer<typeof InteractionActor>;

export const InteractionLifecycle = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "starting",
    "active",
    "suspending",
    "suspended",
    "restoring",
    "repair_required",
    "lost",
    "ending",
    "ended",
    "failed",
  ]),
);

export type InteractionLifecycle = z.infer<typeof InteractionLifecycle>;

/** A non-secret reference to credential authority held by Opengeni Connections.
 * The subject and provider bindings are copied when the browser-auth resource is
 * configured so a later agent cannot swap the UUID to another credential. */
export const InteractionCredentialAuthorityRef = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      connectionId: primitives.uuid,
      connectionSubjectId: z.string().min(1).max(1_024).nullable(),
      providerDomain: primitives.string.trim().min(1).max(512),
    })
    .strict(),
);

export type InteractionCredentialAuthorityRef = z.infer<typeof InteractionCredentialAuthorityRef>;

export function interactionPlacementsEqual(
  left: InteractionPlacement,
  right: InteractionPlacement,
): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "sandbox_group":
      return right.kind === "sandbox_group" && left.sandboxGroupId === right.sandboxGroupId;
    case "connected_machine":
      return right.kind === "connected_machine" && left.sandboxId === right.sandboxId;
    case "attached_device":
      return right.kind === "attached_device" && left.deviceId === right.deviceId;
    case "external_provider":
      return (
        right.kind === "external_provider" &&
        left.providerId === right.providerId &&
        left.placementId === right.placementId
      );
  }
}

export const workspaceRelativeFilePath = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => {
      if (value !== value.trim() || value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value)) {
        return false;
      }
      if (value.includes("\\") || value.includes("\0")) return false;
      const segments = value.split("/");
      return segments.every(
        (segment) =>
          segment.length > 0 &&
          segment !== "." &&
          segment !== ".." &&
          !/[<>:"|?*\u0000-\u001f\u007f]/u.test(segment) &&
          !/[ .]$/u.test(segment) &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment),
      );
    }, "destinationPath must be a portable workspace-relative file path"),
);

export const InteractionRect = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().finite().nonnegative(),
      height: z.number().finite().nonnegative(),
    })
    .strict(),
);

export type InteractionRect = z.infer<typeof InteractionRect>;

export const InteractionRedactedValue = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      redacted: z.literal(true),
      reason: z.enum(["password", "payment", "private", "policy"]),
    })
    .strict(),
);

export type InteractionRedactedValue = z.infer<typeof InteractionRedactedValue>;

export type InteractionSemanticNodeValue = {
  ref: string;
  role: string;
  identifier?: string | undefined;
  name?: string | undefined;
  description?: string | undefined;
  value?: string | InteractionRedactedValue | undefined;
  states: string[];
  bounds?: InteractionRect | undefined;
  actions: string[];
  children?: InteractionSemanticNodeValue[] | undefined;
  native?: { platform: "dom" | "mac_ax" | "at_spi" | "uia"; data: unknown } | undefined;
};

export const InteractionSemanticNode: z.ZodType<InteractionSemanticNodeValue> =
  /* @__PURE__ */ defineSchema(() =>
    z.lazy(() =>
      z
        .object({
          ref: boundedOpaqueId,
          role: z.string().min(1).max(256),
          identifier: z.string().min(1).max(2_048).optional(),
          name: z.string().max(8_192).optional(),
          description: z.string().max(8_192).optional(),
          value: z.union([z.string().max(32_768), InteractionRedactedValue]).optional(),
          states: z.array(z.string().min(1).max(128)).max(64),
          bounds: InteractionRect.optional(),
          actions: z.array(z.string().min(1).max(128)).max(64),
          children: z.array(InteractionSemanticNode).optional(),
          native: z
            .object({
              platform: z.enum(["dom", "mac_ax", "at_spi", "uia"]),
              data: z.json(),
            })
            .strict()
            .optional(),
        })
        .strict(),
    ),
  );

export const InteractionSemanticSnapshot = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.literal("snapshot"),
      roots: z.array(InteractionSemanticNode),
      nodeCount: primitives.nonnegativeInteger.max(INTERACTION_MAX_SEMANTIC_NODES),
      /** Present when the platform stopped reading the tree early: every
       * listed node is real, but nodes after the cut are missing. */
      incomplete: z
        .object({
          reason: z.enum(["time_budget", "node_budget"]),
          /** Nodes found but not read; the true number missing can be larger. */
          unreadCount: z.number().int().nonnegative().max(1_000_000),
        })
        .strict()
        .optional(),
      /** True when no elements are listed because the session reads them with
       * the platform's native window-state tool: reading here as well would
       * invalidate the element tokens that tool handed out. */
      readByNativeTools: z.literal(true).optional(),
    })
    .strict(),
);

export const InteractionSemanticDiff = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.literal("diff"),
      baseObservationId: boundedOpaqueId,
      removedRefs: z.array(boundedOpaqueId).max(INTERACTION_MAX_CHANGED_NODES),
      changed: z.array(InteractionSemanticNode).max(INTERACTION_MAX_CHANGED_NODES),
    })
    .strict(),
);

export const InteractionDiagnosticSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      consoleErrorCount: primitives.nonnegativeInteger,
      failedRequestCount: primitives.nonnegativeInteger,
      downloadCount: primitives.nonnegativeInteger,
      pageErrorCount: primitives.nonnegativeInteger,
    })
    .strict(),
);

export const InteractionOperationState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["prepared", "dispatched", "completed", "failed", "outcome_unknown"]),
);

export type InteractionOperationState = z.infer<typeof InteractionOperationState>;
