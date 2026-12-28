import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { InteractionPlacement, boundedOpaqueId, sha256HexText } from "./primitives";

export const BrowserIdentityStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "archived"]),
);

export type BrowserIdentityStatus = z.infer<typeof BrowserIdentityStatus>;

export const BrowserRevisionComponentKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["chromium_profile", "normalized_web_state", "provider_snapshot"]),
);

export type BrowserRevisionComponentKind = z.infer<typeof BrowserRevisionComponentKind>;

export const BrowserRevisionPortability = /* @__PURE__ */ defineSchema(() =>
  z.enum(["portable", "provider_bound", "placement_bound"]),
);

export type BrowserRevisionPortability = z.infer<typeof BrowserRevisionPortability>;

/** Public, non-secret compatibility declaration for one immutable state
 *  component. Object keys, provider snapshot handles, and encryption material
 *  never enter this contract. */
export const BrowserRevisionMaterialization = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      portability: BrowserRevisionPortability,
      reason: primitives.string.trim().min(1).max(2_048).nullable(),
      platform: z.enum(["linux", "macos", "windows"]).nullable(),
      architecture: z.enum(["x64", "arm64"]).nullable(),
      engine: z.enum(["chromium", "chrome", "firefox", "webkit", "lightpanda", "external"]),
      engineVersion: z.string().min(1).max(256).nullable(),
      driverId: boundedOpaqueId,
      driverSchemaVersion: z.number().int().positive().max(1_000_000),
      profileCrypto: z.enum(["chromium_basic", "chromium_mock_keychain", "platform_bound"]),
      providerId: boundedOpaqueId.nullable(),
      placement: InteractionPlacement.nullable(),
    })
    .strict()
    .superRefine((value, context) => {
      if (value.portability === "portable" && (value.providerId || value.placement)) {
        context.addIssue({
          code: "custom",
          message: "portable state cannot carry a binding",
        });
      }
      if (
        value.portability === "provider_bound" &&
        (!value.providerId || value.placement || !value.reason)
      ) {
        context.addIssue({
          code: "custom",
          message: "provider-bound state requires one provider and reason",
        });
      }
      if (
        value.portability === "placement_bound" &&
        (!value.placement || value.providerId || !value.reason)
      ) {
        context.addIssue({
          code: "custom",
          message: "placement-bound state requires one placement and reason",
        });
      }
      if (value.profileCrypto === "platform_bound" && value.portability !== "placement_bound") {
        context.addIssue({
          code: "custom",
          message: "platform-bound profile encryption requires placement-bound state",
        });
      }
    }),
);

export type BrowserRevisionMaterialization = z.infer<typeof BrowserRevisionMaterialization>;

/** The operating system and architecture a saved Chromium profile opens on.
 *  Chromium encrypts a profile's sign-ins for the system that saved it, so a
 *  browser elsewhere cannot read them. */
export const BrowserStatePlatform = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      platform: z.enum(["linux", "macos", "windows"]),
      architecture: z.enum(["x64", "arm64"]),
    })
    .strict(),
);

export type BrowserStatePlatform = z.infer<typeof BrowserStatePlatform>;

export const BrowserRevisionComponent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      kind: BrowserRevisionComponentKind,
      format: boundedOpaqueId,
      artifactDigest: sha256HexText,
      sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      materialization: BrowserRevisionMaterialization,
    })
    .strict(),
);

export type BrowserRevisionComponent = z.infer<typeof BrowserRevisionComponent>;

export const BrowserRevision = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      identityId: primitives.uuid,
      parentRevisionId: primitives.nullableUuid,
      ordinal: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      sourceBrowserSessionId: primitives.uuid,
      manifestDigest: sha256HexText,
      components: z.array(BrowserRevisionComponent).min(1).max(16),
      createdBySubjectId: z.string().min(1).max(1_024),
      createdAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type BrowserRevision = z.infer<typeof BrowserRevision>;

export const BrowserIdentity = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200),
      status: BrowserIdentityStatus,
      version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      defaultRevisionId: primitives.nullableUuid,
      /** Where the default revision's saved browser opens, so a caller can
       *  pick a matching placement before opening it. Null without a default
       *  revision. Defaults to null for records written before it existed. */
      opensOn: BrowserStatePlatform.nullable().default(null),
      headGeneration: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      revisionCount: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      createdBySubjectId: z.string().min(1).max(1_024),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);

export type BrowserIdentity = z.infer<typeof BrowserIdentity>;

export const BrowserIdentityListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      identities: z.array(BrowserIdentity).max(10_000),
    })
    .strict(),
);

export type BrowserIdentityListResponse = z.infer<typeof BrowserIdentityListResponse>;

export const BrowserRevisionListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      identity: BrowserIdentity,
      revisions: z.array(BrowserRevision).max(10_000),
    })
    .strict(),
);

export type BrowserRevisionListResponse = z.infer<typeof BrowserRevisionListResponse>;

export const CreateBrowserIdentityRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200),
    })
    .strict(),
);

export type CreateBrowserIdentityRequest = z.infer<typeof CreateBrowserIdentityRequest>;

export const UpdateBrowserIdentityRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      name: primitives.string.trim().min(1).max(200).optional(),
      status: BrowserIdentityStatus.optional(),
      defaultRevisionId: primitives.optionalUuid,
    })
    .strict()
    .refine(
      (value) =>
        value.name !== undefined ||
        value.status !== undefined ||
        value.defaultRevisionId !== undefined,
      { message: "browser identity update is empty" },
    ),
);

export type UpdateBrowserIdentityRequest = z.infer<typeof UpdateBrowserIdentityRequest>;

export const BrowserIdentityMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      identity: BrowserIdentity,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);

export type BrowserIdentityMutationResponse = z.infer<typeof BrowserIdentityMutationResponse>;

/** Capture the exact live working profile. The controller derives the parent
 *  from the session's current saved base; callers cannot forge lineage. */
export const PublishBrowserRevisionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      identityId: primitives.uuid,
      expectedHeadGeneration: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      advanceDefault: primitives.boolean.default(true),
    })
    .strict(),
);

export type PublishBrowserRevisionRequest = z.infer<typeof PublishBrowserRevisionRequest>;

export const PublishBrowserRevisionResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      identity: BrowserIdentity,
      revision: BrowserRevision,
      outcome: z.enum(["saved_as_default", "saved_not_default"]),
      replayed: primitives.boolean,
    })
    .strict(),
);

export type PublishBrowserRevisionResponse = z.infer<typeof PublishBrowserRevisionResponse>;
