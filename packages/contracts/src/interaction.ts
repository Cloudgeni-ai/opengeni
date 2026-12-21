import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { RetainedArtifactReferenceSchema } from "./retained-output";
import {
  containsSecretReference,
  referenceKey,
  replaceReferencesDeep,
  tokenizeSecretText,
} from "./secret-references";

export const INTERACTION_PROTOCOL_VERSION = 1 as const;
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
export const BROWSER_CONTROL_PROTOCOL_VERSION = INTERACTION_PROTOCOL_VERSION;
export const BROWSER_CONTROL_WEBSOCKET_PROTOCOL = "opengeni.browser.v1" as const;
export const COMPUTER_CONTROL_WEBSOCKET_PROTOCOL = "opengeni.computer.v1" as const;
export const COMPUTER_RFB_WEBSOCKET_PROTOCOL = "opengeni.computer.rfb.v1" as const;
export const BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX = "opengeni.auth." as const;
export const BROWSER_CONTROL_MAX_JSON_BYTES = 40 * 1024 * 1024;
export const BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES = 64 * 1024;
export const BROWSER_PROFILE_ARTIFACT_FORMAT =
  "opengeni.chromium-profile.v1+gzip+aes-256-gcm" as const;
export const BROWSER_STATE_ARTIFACT_CONTENT_TYPE =
  "application/vnd.opengeni.browser-profile+octet-stream" as const;
export const INTERACTION_MAX_SEMANTIC_NODES = 10_000;
export const INTERACTION_MAX_CHANGED_NODES = 2_000;
export const INTERACTION_MAX_DIAGNOSTIC_ENTRIES = 1_000;
export const INTERACTION_MAX_ACTIONS_PER_BATCH = 32;
/** A batch action resolves at most two locators (drag: from and to). */
export const INTERACTION_MAX_RESOLVED_ACTION_TARGETS = INTERACTION_MAX_ACTIONS_PER_BATCH * 2;
export const INTERACTION_MAX_RESOLVED_TARGET_TEXT = 200;
export const INTERACTION_MAX_WORKSPACE_FILES_PER_COMMAND = 100;
export const INTERACTION_MAX_CLIPBOARD_BYTES = 1024 * 1024;

/**
 * Latest-wins workspace invalidation for Browser/Computer resources. This is
 * deliberately a cursor snapshot rather than a durable event-log entry:
 * consumers refetch authoritative resource lists whenever `revision` advances.
 */
export const WorkspaceInteractionRevisionEvent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workspaceId: primitives.uuid,
      sequence: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      type: z.literal("workspace.interaction.changed"),
      occurredAt: primitives.string.datetime({ offset: true }),
    })
    .strict()
    .refine((event) => event.sequence === event.revision, {
      message: "interaction event sequence must equal revision",
      path: ["sequence"],
    }),
);
export type WorkspaceInteractionRevisionEvent = z.infer<typeof WorkspaceInteractionRevisionEvent>;

const opaqueGeneration = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
);
// Native bridge generations use unpadded base64url; both - and _ can lead.
// Keep the bytes unchanged: generation equality fences old connections.
const attachedBridgeGeneration = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9_-][A-Za-z0-9._:-]*$/u),
);
const boundedOpaqueId = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^\u0000-\u001f\u007f]+$/u),
);
const boundedUrl = /* @__PURE__ */ defineSchema(() =>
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
const boundedHttpUrl = /* @__PURE__ */ defineSchema(() =>
  boundedUrl.refine(
    (value) => {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      );
    },
    { message: "URL must use HTTP(S) and cannot contain credentials" },
  ),
);
const canonicalWebOrigin = /* @__PURE__ */ defineSchema(() =>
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
const sha256Hex = /* @__PURE__ */ defineSchema(() => primitives.string.regex(/^[0-9a-f]{64}$/u));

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

/** Versioned persistent discriminator for experimental disposable contexts. */
export { EPHEMERAL_CHROMIUM_DRIVER_ID, browserSessionStorageMode } from "./browser-storage";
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

/** One live Chrome-profile bridge installed on an enrolled machine. This is a
 *  transport endpoint, not saved browser/login state: BrowserIdentity remains
 *  the immutable, reusable state abstraction. */
export const AttachedBrowserDeviceCapabilities = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      tabInventory: primitives.boolean,
      debuggerAttachment: primitives.boolean,
      semanticObservation: primitives.boolean,
      screenshots: primitives.boolean,
      liveFrames: primitives.boolean,
      humanInput: primitives.boolean,
      diagnostics: primitives.boolean,
      rawCdp: primitives.boolean,
      linkedComputer: primitives.boolean,
    })
    .strict(),
);
export type AttachedBrowserDeviceCapabilities = z.infer<typeof AttachedBrowserDeviceCapabilities>;

export const AttachedBrowserDeviceAnnouncement = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      name: primitives.string.trim().min(1).max(200),
      profileLabel: primitives.string.trim().min(1).max(200).nullable(),
      browserName: primitives.string.trim().min(1).max(100),
      browserVersion: primitives.string.trim().min(1).max(256),
      extensionVersion: primitives.string.trim().min(1).max(256),
      platform: z.enum(["linux", "macos", "windows"]),
      architecture: z.enum(["x64", "arm64"]),
      connectionGeneration: opaqueGeneration,
      inventoryRevision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      tabCount: z.number().int().nonnegative().max(100_000),
      capabilities: AttachedBrowserDeviceCapabilities,
    })
    .strict(),
);
export type AttachedBrowserDeviceAnnouncement = z.infer<typeof AttachedBrowserDeviceAnnouncement>;

/** Why the machine's browser bridge saw one extension connection end. */
export const AttachedBrowserConnectionEndReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "browser_closed_port",
    "browser_message_invalid",
    "browser_output_failed",
    "native_host_lost",
    "agent_rejected",
  ]),
);
export type AttachedBrowserConnectionEndReason = z.infer<typeof AttachedBrowserConnectionEndReason>;

export const AttachedBrowserConnectionEnd = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      deviceId: primitives.uuid,
      connectionGeneration: opaqueGeneration,
      reason: AttachedBrowserConnectionEndReason,
      detail: z.string().min(1).max(512).nullable(),
      endedAt: primitives.dateTime,
      connectedMs: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
);
export type AttachedBrowserConnectionEnd = z.infer<typeof AttachedBrowserConnectionEnd>;

export const AttachedBrowserInventorySnapshot = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      bridgeGeneration: attachedBridgeGeneration,
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      devices: z.array(AttachedBrowserDeviceAnnouncement).max(10_000),
      /** The bridge's recent ended connections; absent from older agents. */
      connectionEnds: z.array(AttachedBrowserConnectionEnd).max(64).optional(),
    })
    .strict()
    .superRefine((snapshot, context) => {
      const ids = new Set<string>();
      for (const [index, device] of snapshot.devices.entries()) {
        if (ids.has(device.id)) {
          context.addIssue({
            code: "custom",
            path: ["devices", index, "id"],
            message: "device ids must be unique within one inventory snapshot",
          });
        }
        ids.add(device.id);
      }
    }),
);
export type AttachedBrowserInventorySnapshot = z.infer<typeof AttachedBrowserInventorySnapshot>;

export const AttachedBrowserDevice = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      enrollmentId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200),
      profileLabel: primitives.string.trim().min(1).max(200).nullable(),
      browserName: primitives.string.trim().min(1).max(100),
      browserVersion: primitives.string.trim().min(1).max(256),
      extensionVersion: primitives.string.trim().min(1).max(256),
      platform: z.enum(["linux", "macos", "windows"]),
      architecture: z.enum(["x64", "arm64"]),
      state: z.enum(["connected", "disconnected"]),
      connectionGeneration: opaqueGeneration,
      inventoryRevision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      tabCount: z.number().int().nonnegative().max(100_000),
      capabilities: AttachedBrowserDeviceCapabilities,
      lastSeenAt: primitives.string.datetime({ offset: true }),
      disconnectedAt: primitives.string.datetime({ offset: true }).nullable(),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
    })
    .strict()
    .superRefine((device, context) => {
      if ((device.state === "connected") !== (device.disconnectedAt === null)) {
        context.addIssue({
          code: "custom",
          path: ["disconnectedAt"],
          message: "connected state and disconnectedAt must agree",
        });
      }
    }),
);
export type AttachedBrowserDevice = z.infer<typeof AttachedBrowserDevice>;

/** One enrolled machine agent currently reporting its browser-bridge inventory.
 * A bridge with zero devices is operational but has no Chrome profile connected
 * through the Opengeni extension yet. `sandboxId` and `machineName` name the
 * Connected Machine it runs on (the sandbox a session's active machine points
 * to, and that machine's plain name); null when unknown. */
export const AttachedBrowserBridge = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      enrollmentId: primitives.uuid,
      sandboxId: z.string().uuid().nullable().default(null),
      machineName: z.string().nullable().default(null),
      state: z.enum(["online", "offline"]),
      bridgeGeneration: attachedBridgeGeneration,
      inventoryRevision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      connectedProfileCount: z.number().int().nonnegative().max(10_000),
      lastSeenAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);
export type AttachedBrowserBridge = z.infer<typeof AttachedBrowserBridge>;

export const AttachedBrowserDeviceListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      bridges: z.array(AttachedBrowserBridge).max(10_000),
      devices: z.array(AttachedBrowserDevice).max(10_000),
    })
    .strict(),
);
export type AttachedBrowserDeviceListResponse = z.infer<typeof AttachedBrowserDeviceListResponse>;

export const AttachedBrowserTab = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: boundedOpaqueId,
      windowId: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      index: z.number().int().nonnegative().max(100_000),
      title: z.string().max(8_192),
      url: boundedUrl.nullable(),
      active: primitives.boolean,
      pinned: primitives.boolean,
      incognito: primitives.boolean,
      audible: primitives.boolean,
      discarded: primitives.boolean,
      controllable: primitives.boolean,
      unavailableReason: primitives.string.trim().min(1).max(2_048).nullable(),
    })
    .strict()
    .superRefine((tab, context) => {
      if (tab.controllable === (tab.unavailableReason !== null)) {
        context.addIssue({
          code: "custom",
          path: ["unavailableReason"],
          message: "unavailableReason is required exactly when a tab is not controllable",
        });
      }
    }),
);
export type AttachedBrowserTab = z.infer<typeof AttachedBrowserTab>;

export const AttachedBrowserTabListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      deviceId: primitives.uuid,
      connectionGeneration: opaqueGeneration,
      inventoryRevision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      tabs: z.array(AttachedBrowserTab).max(100_000),
    })
    .strict(),
);
export type AttachedBrowserTabListResponse = z.infer<typeof AttachedBrowserTabListResponse>;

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
      artifactDigest: sha256Hex,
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
      manifestDigest: sha256Hex,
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

export const NetworkRouteStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "archived"]),
);
export type NetworkRouteStatus = z.infer<typeof NetworkRouteStatus>;

export const NetworkRouteConfiguration = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("direct") }).strict(),
    z
      .object({
        kind: z.literal("proxy"),
        protocol: z.enum(["http", "https", "socks5"]),
        host: primitives.string.trim().min(1).max(253),
        port: z.number().int().min(1).max(65_535),
        credential: InteractionCredentialAuthorityRef.nullable(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("managed"),
        providerId: boundedOpaqueId,
        routeId: boundedOpaqueId,
        egressClass: z.enum(["datacenter", "residential", "isp"]),
        region: primitives.string.trim().min(1).max(128).nullable(),
        credential: InteractionCredentialAuthorityRef.nullable(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("tunnel"),
        placement: InteractionPlacement,
        tunnelId: boundedOpaqueId,
      })
      .strict(),
  ]),
);
export type NetworkRouteConfiguration = z.infer<typeof NetworkRouteConfiguration>;

export const NetworkRouteConsistency = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      dns: z.enum(["placement", "proxy", "provider"]),
      expectedPublicIp: primitives.string.trim().min(1).max(128).nullable(),
      expectedRegion: primitives.string.trim().min(1).max(128).nullable(),
      locale: primitives.string.trim().min(1).max(64).nullable(),
      timezone: primitives.string.trim().min(1).max(128).nullable(),
      geolocation: z
        .object({
          latitude: z.number().finite().min(-90).max(90),
          longitude: z.number().finite().min(-180).max(180),
          accuracyMeters: z.number().finite().positive().max(1_000_000),
        })
        .strict()
        .nullable(),
      webRtc: z.enum(["default", "disable_non_proxied_udp", "proxy_only"]),
      stability: z.enum(["session", "sticky", "persistent"]),
    })
    .strict(),
);
export type NetworkRouteConsistency = z.infer<typeof NetworkRouteConsistency>;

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

/** One secret-free compatibility rule shared by configuration, persistence,
 * and launch. `null` placement means the ordinary managed sandbox default. */
export function networkRoutePlacementCompatibilityIssue(
  configuration: NetworkRouteConfiguration,
  consistency: NetworkRouteConsistency,
  placement: InteractionPlacement | null,
): string | null {
  if (configuration.kind === "tunnel") {
    if (!placement || !interactionPlacementsEqual(configuration.placement, placement)) {
      return "Tunnel route is bound to another placement";
    }
  }
  if (configuration.kind === "managed") {
    if (placement?.kind !== "external_provider") {
      return "Managed NetworkRoutes require an external browser provider placement";
    }
    if (configuration.providerId !== placement.providerId) {
      return "Managed NetworkRoute belongs to another external browser provider";
    }
    if (configuration.credential !== null) {
      return "Managed provider routes cannot use a separate proxy credential";
    }
    if (consistency.dns !== "provider") {
      return "Managed provider routes require provider DNS";
    }
    if (configuration.providerId === "browserbase") {
      if (configuration.routeId !== "default" || configuration.egressClass !== "residential") {
        return "Browserbase supports only its default managed residential route";
      }
      if (configuration.region !== null && !/^[A-Za-z]{2}$/u.test(configuration.region)) {
        return "Browserbase managed route region must be a two-letter country code";
      }
      if (consistency.stability !== "session") {
        return "Browserbase managed routing cannot promise a stable IP across sessions";
      }
    } else if (configuration.providerId !== "kernel") {
      return `Managed NetworkRoute provider ${configuration.providerId} is unsupported`;
    }
    return null;
  }
  if (placement?.kind === "external_provider") {
    return "External browser providers require a provider-managed NetworkRoute";
  }
  const expectedDns = configuration.kind === "proxy" ? "proxy" : "placement";
  if (consistency.dns !== expectedDns) {
    return `Network route ${configuration.kind} cannot provide ${consistency.dns} DNS`;
  }
  if (consistency.webRtc === "proxy_only" && configuration.kind !== "proxy") {
    return "WebRTC proxy-only routing requires a proxy network route";
  }
  if (placement?.kind === "attached_device") {
    if (configuration.kind === "proxy") {
      return "Attached Chrome cannot change its process-scoped proxy configuration";
    }
    if (
      consistency.locale !== null ||
      consistency.timezone !== null ||
      consistency.geolocation !== null ||
      consistency.webRtc !== "default"
    ) {
      return "Attached Chrome cannot change process-scoped route emulation";
    }
  }
  return null;
}

export const NetworkRoute = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200),
      status: NetworkRouteStatus,
      configuration: NetworkRouteConfiguration,
      consistency: NetworkRouteConsistency,
      version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      createdBySubjectId: z.string().min(1).max(1_024),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
    })
    .strict(),
);
export type NetworkRoute = z.infer<typeof NetworkRoute>;

export const NetworkRouteListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      routes: z.array(NetworkRoute).max(10_000),
    })
    .strict(),
);
export type NetworkRouteListResponse = z.infer<typeof NetworkRouteListResponse>;

export const CreateNetworkRouteRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      name: primitives.string.trim().min(1).max(200),
      configuration: NetworkRouteConfiguration,
      consistency: NetworkRouteConsistency,
    })
    .strict(),
);
export type CreateNetworkRouteRequest = z.infer<typeof CreateNetworkRouteRequest>;

export const UpdateNetworkRouteRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      name: primitives.string.trim().min(1).max(200).optional(),
      status: NetworkRouteStatus.optional(),
      configuration: NetworkRouteConfiguration.optional(),
      consistency: NetworkRouteConsistency.optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.name !== undefined ||
        value.status !== undefined ||
        value.configuration !== undefined ||
        value.consistency !== undefined,
      { message: "network route update is empty" },
    ),
);
export type UpdateNetworkRouteRequest = z.infer<typeof UpdateNetworkRouteRequest>;

export const NetworkRouteMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      route: NetworkRoute,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);
export type NetworkRouteMutationResponse = z.infer<typeof NetworkRouteMutationResponse>;

export const SiteAuthAuthority = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        id: boundedOpaqueId,
        kind: z.literal("external_provider"),
        label: primitives.string.trim().min(1).max(200),
        adapterId: boundedOpaqueId,
        /** Opaque provider-owned auth-connection reference. It is meaningful
         * only to the named adapter and never treated as credential material. */
        connectionId: boundedOpaqueId,
        credential: InteractionCredentialAuthorityRef.nullable(),
      })
      .strict(),
  ]),
);
export type SiteAuthAuthority = z.infer<typeof SiteAuthAuthority>;

export const SiteAuthMethod = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: boundedOpaqueId,
      kind: z.enum(["password", "sso", "magic_link", "passkey", "external"]),
      label: primitives.string.trim().min(1).max(200),
      authorityIds: z.array(boundedOpaqueId).min(1).max(32),
    })
    .strict(),
);
export type SiteAuthMethod = z.infer<typeof SiteAuthMethod>;

export const SiteAuthHealthPolicy = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      mode: z.enum(["on_use", "maintained"]),
      intervalSeconds: z.number().int().min(60).max(31_536_000).nullable(),
      automaticRepair: primitives.boolean,
    })
    .strict()
    .superRefine((policy, context) => {
      if (policy.mode === "maintained" && policy.intervalSeconds === null) {
        context.addIssue({ code: "custom", message: "maintained auth requires an interval" });
      }
      if (policy.mode === "on_use" && policy.intervalSeconds !== null) {
        context.addIssue({ code: "custom", message: "on-use auth cannot have an interval" });
      }
    }),
);
export type SiteAuthHealthPolicy = z.infer<typeof SiteAuthHealthPolicy>;

export const SiteAuthVerificationState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["unknown", "verified", "needs_repair", "failed"]),
);
export type SiteAuthVerificationState = z.infer<typeof SiteAuthVerificationState>;

export const SiteAuthMaintenance = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      action: z.enum(["health_check", "repair"]),
      /** Hidden until the durable session start has been confirmed. */
      sessionId: primitives.nullableUuid,
      dueAt: primitives.string.datetime({ offset: true }),
      startedAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict(),
);
export type SiteAuthMaintenance = z.infer<typeof SiteAuthMaintenance>;

/** Trusted service provenance for scheduler-authored maintenance sessions. */
export const SITE_AUTH_MAINTENANCE_OPERATION_CONTEXT_KEY =
  "opengeniSiteAuthMaintenanceOperationId" as const;
export const SITE_AUTH_MAINTENANCE_CONNECTION_CONTEXT_KEY = "opengeniSiteAuthConnectionId" as const;

const SiteAuthConnectionConfiguration = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(200),
      accountLabel: primitives.string.trim().min(1).max(200),
      origins: z.array(canonicalWebOrigin).min(1).max(64),
      loginUrl: boundedHttpUrl.nullable(),
      verificationUrlPrefixes: z.array(boundedHttpUrl).max(32),
      authorities: z.array(SiteAuthAuthority).min(1).max(32),
      methods: z.array(SiteAuthMethod).min(1).max(32),
      preferredIdentityId: primitives.nullableUuid,
      preferredPlacement: InteractionPlacement.nullable(),
      preferredNetworkRouteId: primitives.nullableUuid,
      healthPolicy: SiteAuthHealthPolicy,
    })
    .strict(),
);

function validateSiteAuthConfiguration(
  connection: z.infer<typeof SiteAuthConnectionConfiguration>,
  context: z.RefinementCtx,
): void {
  if (
    connection.preferredIdentityId &&
    (connection.preferredPlacement?.kind === "attached_device" ||
      connection.preferredPlacement?.kind === "external_provider")
  ) {
    context.addIssue({
      code: "custom",
      path: ["preferredIdentityId"],
      message: "the preferred placement owns its live profile identity",
    });
  }
  if (new Set(connection.origins).size !== connection.origins.length) {
    context.addIssue({ code: "custom", path: ["origins"], message: "origins repeat" });
  }
  if (
    new Set(connection.verificationUrlPrefixes).size !== connection.verificationUrlPrefixes.length
  ) {
    context.addIssue({
      code: "custom",
      path: ["verificationUrlPrefixes"],
      message: "verification URL prefixes repeat",
    });
  }
  const allowedOrigins = new Set(connection.origins);
  const checkedUrls = [
    ...(connection.loginUrl ? [{ path: ["loginUrl"], value: connection.loginUrl }] : []),
    ...connection.verificationUrlPrefixes.map((value, index) => ({
      path: ["verificationUrlPrefixes", index],
      value,
    })),
  ];
  for (const checked of checkedUrls) {
    if (!allowedOrigins.has(new URL(checked.value).origin)) {
      context.addIssue({
        code: "custom",
        path: checked.path,
        message: "URL origin must be explicitly allowed",
      });
    }
  }
  const authorityIds = new Set(connection.authorities.map((authority) => authority.id));
  if (authorityIds.size !== connection.authorities.length) {
    context.addIssue({ code: "custom", path: ["authorities"], message: "authority ids repeat" });
  }
  const methodIds = new Set(connection.methods.map((method) => method.id));
  if (methodIds.size !== connection.methods.length) {
    context.addIssue({ code: "custom", path: ["methods"], message: "method ids repeat" });
  }
  for (const [index, method] of connection.methods.entries()) {
    if (new Set(method.authorityIds).size !== method.authorityIds.length) {
      context.addIssue({
        code: "custom",
        path: ["methods", index, "authorityIds"],
        message: "method authority ids repeat",
      });
    }
    if (method.authorityIds.some((id) => !authorityIds.has(id))) {
      context.addIssue({
        code: "custom",
        path: ["methods", index, "authorityIds"],
        message: "method references an unknown authority",
      });
    }
  }
}

export const SiteAuthConnection = /* @__PURE__ */ defineSchema(() =>
  SiteAuthConnectionConfiguration.extend({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    status: z.enum(["active", "archived"]),
    verificationState: SiteAuthVerificationState,
    lastVerifiedAt: primitives.string.datetime({ offset: true }).nullable(),
    lastVerifiedUrl: boundedUrl.nullable(),
    lastCheckedAt: primitives.string.datetime({ offset: true }).nullable(),
    nextCheckAt: primitives.string.datetime({ offset: true }).nullable(),
    maintenance: SiteAuthMaintenance.nullable(),
    repairCode: boundedOpaqueId.nullable(),
    version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
    createdBySubjectId: z.string().min(1).max(1_024),
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
  }).superRefine(validateSiteAuthConfiguration),
);
export type SiteAuthConnection = z.infer<typeof SiteAuthConnection>;

export const SiteAuthConnectionListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      connections: z.array(SiteAuthConnection).max(10_000),
    })
    .strict(),
);
export type SiteAuthConnectionListResponse = z.infer<typeof SiteAuthConnectionListResponse>;

export const CreateSiteAuthConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  SiteAuthConnectionConfiguration.extend({
    operationId: primitives.uuid,
  }).superRefine(validateSiteAuthConfiguration),
);
export type CreateSiteAuthConnectionRequest = z.infer<typeof CreateSiteAuthConnectionRequest>;

export const UpdateSiteAuthConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  SiteAuthConnectionConfiguration.partial()
    .extend({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      status: z.enum(["active", "archived"]).optional(),
    })
    .strict()
    .refine(
      (value) =>
        Object.keys(value).some((key) => !["operationId", "expectedVersion"].includes(key)),
      {
        message: "site auth connection update is empty",
      },
    ),
);
export type UpdateSiteAuthConnectionRequest = z.infer<typeof UpdateSiteAuthConnectionRequest>;

export const SiteAuthConnectionMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      connection: SiteAuthConnection,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);
export type SiteAuthConnectionMutationResponse = z.infer<typeof SiteAuthConnectionMutationResponse>;

export const AuthRunState = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "discovering",
    "awaiting_choice",
    "awaiting_external_action",
    "working",
    "verified",
    "failed",
    "cancelled",
  ]),
);
export type AuthRunState = z.infer<typeof AuthRunState>;

export const AuthRunChoice = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: boundedOpaqueId,
      label: primitives.string.trim().min(1).max(200),
      methodId: boundedOpaqueId,
    })
    .strict(),
);
export type AuthRunChoice = z.infer<typeof AuthRunChoice>;

export const AuthRunExternalAction = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.enum(["push", "security_key", "passkey", "device", "human", "other"]),
      label: primitives.string.trim().min(1).max(500),
      expiresAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict(),
);
export type AuthRunExternalAction = z.infer<typeof AuthRunExternalAction>;

export const AuthRun = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      siteAuthConnectionId: primitives.uuid,
      browserSessionId: primitives.uuid,
      targetId: boundedOpaqueId,
      controllerGeneration: opaqueGeneration,
      targetGeneration: opaqueGeneration,
      documentGeneration: opaqueGeneration.nullable(),
      purpose: z.enum(["authenticate", "health_check", "repair"]),
      methodId: boundedOpaqueId.nullable(),
      authorityId: boundedOpaqueId.nullable(),
      state: AuthRunState,
      choices: z.array(AuthRunChoice).max(64),
      externalAction: AuthRunExternalAction.nullable(),
      interventionId: primitives.nullableUuid,
      verifiedUrl: boundedUrl.nullable(),
      failureCode: boundedOpaqueId.nullable(),
      version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      operationId: primitives.uuid,
      createdBySubjectId: z.string().min(1).max(1_024),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict()
    .superRefine((run, context) => {
      const settled =
        run.state === "verified" || run.state === "failed" || run.state === "cancelled";
      if (settled !== (run.settledAt !== null)) {
        context.addIssue({
          code: "custom",
          path: ["settledAt"],
          message: "settled state and timestamp must agree",
        });
      }
      if ((run.state === "verified") !== (run.verifiedUrl !== null)) {
        context.addIssue({
          code: "custom",
          path: ["verifiedUrl"],
          message: "verified URL requires verified state",
        });
      }
      if ((run.state === "failed") !== (run.failureCode !== null)) {
        context.addIssue({
          code: "custom",
          path: ["failureCode"],
          message: "failure code requires failed state",
        });
      }
      if ((run.state === "awaiting_choice") !== run.choices.length > 0) {
        context.addIssue({
          code: "custom",
          path: ["choices"],
          message: "choices require awaiting-choice state",
        });
      }
      if ((run.state === "awaiting_external_action") !== (run.externalAction !== null)) {
        context.addIssue({
          code: "custom",
          path: ["externalAction"],
          message: "external action requires its waiting state",
        });
      }
    }),
);
export type AuthRun = z.infer<typeof AuthRun>;

export const AuthRunListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ runs: z.array(AuthRun).max(10_000) }).strict(),
);
export type AuthRunListResponse = z.infer<typeof AuthRunListResponse>;

export const AuthRunMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      run: AuthRun,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);
export type AuthRunMutationResponse = z.infer<typeof AuthRunMutationResponse>;

export const StartAuthRunRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      siteAuthConnectionId: primitives.uuid,
      targetId: boundedOpaqueId,
      expectedTargetGeneration: opaqueGeneration,
      expectedDocumentGeneration: opaqueGeneration.nullable(),
      purpose: z.enum(["authenticate", "health_check", "repair"]).optional(),
      methodId: boundedOpaqueId.optional(),
      authorityId: boundedOpaqueId.optional(),
    })
    .strict(),
);
export type StartAuthRunRequest = z.infer<typeof StartAuthRunRequest>;

export const ReportAuthRunPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      methodId: boundedOpaqueId.optional(),
      authorityId: boundedOpaqueId.optional(),
      state: z.enum([
        "awaiting_choice",
        "awaiting_external_action",
        "working",
        "failed",
        "cancelled",
      ]),
      choices: z.array(AuthRunChoice).max(64).optional(),
      externalAction: AuthRunExternalAction.nullable().optional(),
      failureCode: boundedOpaqueId.nullable().optional(),
    })
    .strict()
    .superRefine((report, context) => {
      if ((report.state === "awaiting_choice") !== Boolean(report.choices?.length)) {
        context.addIssue({
          code: "custom",
          path: ["choices"],
          message: "choices require awaiting-choice state",
        });
      }
      if ((report.state === "awaiting_external_action") !== Boolean(report.externalAction)) {
        context.addIssue({
          code: "custom",
          path: ["externalAction"],
          message: "external action requires its waiting state",
        });
      }
      if ((report.state === "failed") !== Boolean(report.failureCode)) {
        context.addIssue({
          code: "custom",
          path: ["failureCode"],
          message: "failure code requires failed state",
        });
      }
    }),
);
export type ReportAuthRunPayload = z.infer<typeof ReportAuthRunPayload>;

export const ReportAuthRunRequest = /* @__PURE__ */ defineSchema(() =>
  ReportAuthRunPayload.safeExtend({
    operationId: primitives.uuid,
  }),
);
export type ReportAuthRunRequest = z.infer<typeof ReportAuthRunRequest>;

/** Public request for advancing a provider-managed AuthRun. Provider secrets,
 * profile names, browser ids, and hosted-login URLs stay behind browserd. */
export const ExternalAuthRunRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      action: z.enum(["start", "poll"]),
    })
    .strict(),
);
export type ExternalAuthRunRequest = z.infer<typeof ExternalAuthRunRequest>;

export const ExternalAuthRunResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      run: AuthRun,
      status: z.enum(["working", "needs_human", "ready_to_verify", "failed"]),
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);
export type ExternalAuthRunResponse = z.infer<typeof ExternalAuthRunResponse>;

/** Human-only request for opening the provider's ephemeral hosted login UI. */
export const ExternalAuthInteractiveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
);
export type ExternalAuthInteractiveRequest = z.infer<typeof ExternalAuthInteractiveRequest>;

export const ExternalAuthInteractiveResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      authRunId: primitives.uuid,
      url: boundedHttpUrl,
      expiresAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict(),
);
export type ExternalAuthInteractiveResponse = z.infer<typeof ExternalAuthInteractiveResponse>;

/** Controller-private Kernel/host-adapter command. This crosses only the
 * authenticated API -> browserd control channel; it is not a model tool. */
export const BrowserExternalAuthCommand = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      operationId: primitives.uuid,
      authRunId: primitives.uuid,
      adapterId: boundedOpaqueId,
      connectionId: boundedOpaqueId,
      action: z.enum(["start", "poll", "interactive"]),
    })
    .strict(),
);
export type BrowserExternalAuthCommand = z.infer<typeof BrowserExternalAuthCommand>;

export const BrowserExternalAuthResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      state: z.enum(["authenticated", "in_progress", "needs_human", "failed"]),
      externalAction: AuthRunExternalAction.nullable(),
      interactiveUrl: boundedHttpUrl.nullable(),
      failureCode: boundedOpaqueId.nullable(),
      profileLoaded: primitives.boolean,
    })
    .strict()
    .superRefine((result, context) => {
      if ((result.state === "needs_human") !== (result.externalAction !== null)) {
        context.addIssue({
          code: "custom",
          path: ["externalAction"],
          message: "human external-auth state requires an action",
        });
      }
      if ((result.state === "failed") !== (result.failureCode !== null)) {
        context.addIssue({
          code: "custom",
          path: ["failureCode"],
          message: "failed external-auth state requires a failure code",
        });
      }
      if (result.interactiveUrl !== null && result.state !== "needs_human") {
        context.addIssue({
          code: "custom",
          path: ["interactiveUrl"],
          message: "interactive URL requires a human external-auth state",
        });
      }
      if (result.profileLoaded && result.state !== "authenticated") {
        context.addIssue({
          code: "custom",
          path: ["profileLoaded"],
          message: "only authenticated external auth can load a profile",
        });
      }
    }),
);
export type BrowserExternalAuthResult = z.infer<typeof BrowserExternalAuthResult>;

export const VerifyAuthRunRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
);
export type VerifyAuthRunRequest = z.infer<typeof VerifyAuthRunRequest>;

export const InteractionInterventionStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["open", "completed", "dismissed", "expired", "cancelled"]),
);
export type InteractionInterventionStatus = z.infer<typeof InteractionInterventionStatus>;

export const InteractionIntervention = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      resourceKind: z.enum(["browser_session", "computer_session"]),
      resourceId: primitives.uuid,
      targetId: boundedOpaqueId,
      controllerGeneration: opaqueGeneration,
      targetGeneration: opaqueGeneration,
      documentGeneration: opaqueGeneration.nullable(),
      kind: z.enum(["manual_login", "mfa", "external_action", "confirmation", "other"]),
      reason: primitives.string.trim().min(1).max(2_048),
      status: InteractionInterventionStatus,
      authRunId: primitives.nullableUuid,
      originatingSessionId: primitives.uuid,
      originatingTurnId: primitives.nullableUuid,
      originatingAttemptId: primitives.nullableUuid,
      originatingToolOperationId: primitives.nullableUuid,
      responseActorSubjectId: z.string().min(1).max(1_024).nullable(),
      version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      operationId: primitives.uuid,
      expiresAt: primitives.string.datetime({ offset: true }),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict(),
);
export type InteractionIntervention = z.infer<typeof InteractionIntervention>;

export const InteractionInterventionListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ interventions: z.array(InteractionIntervention).max(10_000) }).strict(),
);
export type InteractionInterventionListResponse = z.infer<
  typeof InteractionInterventionListResponse
>;

export const CreateInteractionInterventionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      resourceKind: z.enum(["browser_session", "computer_session"]),
      resourceId: primitives.uuid,
      targetId: boundedOpaqueId,
      expectedControllerGeneration: opaqueGeneration,
      expectedTargetGeneration: opaqueGeneration,
      expectedDocumentGeneration: opaqueGeneration.nullable(),
      kind: z.enum(["manual_login", "mfa", "external_action", "confirmation", "other"]),
      reason: primitives.string.trim().min(1).max(2_048),
      authRunId: primitives.optionalUuid,
      expiresInSeconds: z.number().int().min(30).max(86_400).default(900),
    })
    .strict(),
);
export type CreateInteractionInterventionRequest = z.infer<
  typeof CreateInteractionInterventionRequest
>;

export const ResolveInteractionInterventionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      outcome: z.enum(["completed", "dismissed"]),
    })
    .strict(),
);
export type ResolveInteractionInterventionRequest = z.infer<
  typeof ResolveInteractionInterventionRequest
>;

export const InteractionInterventionMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      intervention: InteractionIntervention,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);
export type InteractionInterventionMutationResponse = z.infer<
  typeof InteractionInterventionMutationResponse
>;

/** Canonical model/Codemode input for one typed browser/computer human wait. */
export const INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME = "interaction__interaction_request_human";

/**
 * A request may name the generations its caller observed. Omitted ones are
 * read from the target as it is when the turn pauses (or from the auth run
 * it names), so an agent that never saw them can still hand a target over.
 */
export const RequestHumanInteractionToolInput = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("operation", [
    z.object({ operation: z.literal("wait"), interventionId: primitives.uuid }).strict(),
    z
      .object({
        operation: z.literal("request"),
        resourceKind: z.enum(["browser_session", "computer_session"]),
        resourceId: primitives.uuid,
        targetId: boundedOpaqueId,
        expectedControllerGeneration: opaqueGeneration.optional(),
        expectedTargetGeneration: opaqueGeneration.optional(),
        expectedDocumentGeneration: opaqueGeneration.nullable().optional(),
        kind: z.enum(["manual_login", "mfa", "external_action", "confirmation", "other"]),
        reason: primitives.string.trim().min(1).max(2_048),
        authRunId: primitives.optionalUuid,
        expiresInSeconds: z.number().int().min(30).max(86_400).default(900),
      })
      .strict(),
  ]),
);
export type RequestHumanInteractionToolInput = z.infer<typeof RequestHumanInteractionToolInput>;

export const RequestHumanInteractionToolOutput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      intervention: InteractionIntervention,
      observation: z.lazy(() => z.union([BrowserObservation, ComputerObservation])).nullable(),
      observationErrorCode: z.string().min(1).max(128).nullable(),
    })
    .strict(),
);
export type RequestHumanInteractionToolOutput = z.infer<typeof RequestHumanInteractionToolOutput>;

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

export const BrowserDownloadStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["in_progress", "completed", "cancelled", "failed", "unavailable"]),
);
export type BrowserDownloadStatus = z.infer<typeof BrowserDownloadStatus>;

/** One browser-produced file. Its bytes remain private to the exact controller
 * until an explicit save publishes and materializes them. No placement path or
 * source URL crosses this contract. */
export const BrowserDownload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId.nullable(),
      filename: z
        .string()
        .min(1)
        .max(4_096)
        .regex(/^[^\u0000-\u001f\u007f]+$/u),
      status: BrowserDownloadStatus,
      receivedBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      totalBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).nullable(),
      sha256: sha256Hex.nullable(),
      version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      startedAt: primitives.string.datetime({ offset: true }),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
      failureCode: boundedOpaqueId.nullable(),
    })
    .strict()
    .superRefine((download, context) => {
      const terminal = download.status !== "in_progress";
      if (terminal !== (download.settledAt !== null)) {
        context.addIssue({
          code: "custom",
          path: ["settledAt"],
          message: "download settlement must match its terminal status",
        });
      }
      if (
        (download.status === "failed" || download.status === "unavailable") !==
        (download.failureCode !== null)
      ) {
        context.addIssue({
          code: "custom",
          path: ["failureCode"],
          message: "failed or unavailable downloads require one failure code",
        });
      }
      if (download.status === "completed") {
        if (download.sha256 === null || download.totalBytes !== download.receivedBytes) {
          context.addIssue({
            code: "custom",
            path: ["sha256"],
            message: "completed downloads require exact bytes and SHA-256",
          });
        }
      } else if (download.sha256 !== null) {
        context.addIssue({
          code: "custom",
          path: ["sha256"],
          message: "only completed downloads carry a SHA-256",
        });
      }
    }),
);
export type BrowserDownload = z.infer<typeof BrowserDownload>;

export const BrowserDownloadListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      downloads: z.array(BrowserDownload).max(10_000),
    })
    .strict(),
);
export type BrowserDownloadListResponse = z.infer<typeof BrowserDownloadListResponse>;

const workspaceRelativeFilePath = /* @__PURE__ */ defineSchema(() =>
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

export const BrowserDownloadSaveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      destinationPath: workspaceRelativeFilePath,
      overwrite: primitives.boolean.default(false),
    })
    .strict(),
);
export type BrowserDownloadSaveRequest = z.infer<typeof BrowserDownloadSaveRequest>;

export const BrowserDownloadSaveResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      download: BrowserDownload,
      destinationPath: workspaceRelativeFilePath,
      fileId: primitives.uuid,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);
export type BrowserDownloadSaveResponse = z.infer<typeof BrowserDownloadSaveResponse>;

/** Returned only to save callers opting in with respondAsync=true:
 * `uploading` while the download moves from the browser to storage, then
 * `importing` while the sandbox downloads it into the workspace, with the
 * bytes moved so far. Saving again with the same operation follows it. */
export const BrowserDownloadSaveProgress = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      state: z.enum(["uploading", "importing"]),
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      retryAfterMs: primitives.nonnegativeInteger.max(60_000),
      transferredBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
      sizeBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict(),
);
export type BrowserDownloadSaveProgress = z.infer<typeof BrowserDownloadSaveProgress>;

/** What browser_download_save tells the model about a save still moving
 * the download. Every clause holds in every case: calling again with the
 * same arguments while the save runs joins it; a save that ended without a
 * result starts again. */
export function browserDownloadSaveProgressMessage(
  progress: Partial<Pick<BrowserDownloadSaveProgress, "state">> &
    Pick<BrowserDownloadSaveProgress, "transferredBytes" | "sizeBytes">,
): string {
  // The size is named only while it is known (a size of 0 is not yet known).
  const done =
    progress.transferredBytes === undefined
      ? ""
      : progress.sizeBytes
        ? ` (${progress.transferredBytes} of ${progress.sizeBytes} bytes so far)`
        : ` (${progress.transferredBytes} bytes so far)`;
  const where =
    progress.state === "uploading"
      ? `The download is still uploading from the browser to storage${done}.`
      : progress.state === "importing"
        ? `The download is still being written into the workspace${done}.`
        : // No step has answered yet, so which leg it is on is not known.
          `The download is still being saved into the workspace${done}.`;
  return `${where} Call browser_download_save again with the same arguments: while the save runs, that call joins it instead of starting another.`;
}

/** browser_download_save's result while the save still runs: its progress
 * and what to do next. The finished result is a {@link BrowserDownloadSaveResponse}. */
export const BrowserDownloadSaveToolProgress = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Absent when the tool's time ran out before any step answered. */
      state: z.enum(["uploading", "importing"]).optional(),
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      transferredBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
      sizeBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
      message: z.string().min(1).max(1_024),
    })
    .strict(),
);
export type BrowserDownloadSaveToolProgress = z.infer<typeof BrowserDownloadSaveToolProgress>;

export const BrowserDownloadSaveToolResult = /* @__PURE__ */ defineSchema(() =>
  z.union([BrowserDownloadSaveResponse, BrowserDownloadSaveToolProgress]),
);
export type BrowserDownloadSaveToolResult = z.infer<typeof BrowserDownloadSaveToolResult>;

/** One signed PUT of an object uploaded in parts: the bytes from `offset`
 * for `sizeBytes`. The server joins the parts once all are uploaded. */
export const SignedUploadPart = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      partNumber: z.number().int().min(1).max(50_000),
      offset: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      url: boundedHttpUrl,
      requiredHeaders: z.record(z.string().min(1).max(256), z.string().max(8_192)),
    })
    .strict(),
);
export type SignedUploadPart = z.infer<typeof SignedUploadPart>;

/** Where a controller uploads one object: one signed PUT, or signed part PUTs
 * that together cover the object exactly, in order. */
export const SignedObjectUploadTarget = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z
      .object({
        url: boundedHttpUrl,
        requiredHeaders: z.record(z.string().min(1).max(256), z.string().max(8_192)),
        expiresAt: primitives.string.datetime({ offset: true }),
      })
      .strict(),
    z
      .object({
        parts: z
          .array(SignedUploadPart)
          .min(1)
          .max(50_000)
          .superRefine((parts, context) => {
            let offset = 0;
            for (const [index, part] of parts.entries()) {
              if (part.partNumber !== index + 1 || part.offset !== offset) {
                context.addIssue({
                  code: "custom",
                  path: [index],
                  message: "upload parts must be numbered from 1 and cover the object in order",
                });
                return;
              }
              offset += part.sizeBytes;
            }
          }),
        expiresAt: primitives.string.datetime({ offset: true }),
      })
      .strict(),
  ]),
);
export type SignedObjectUploadTarget = z.infer<typeof SignedObjectUploadTarget>;

/** Controller-private, narrow object authority for publishing one exact
 * completed download. Signed URLs and headers never appear in public SDK or
 * durable controller receipts. */
export const BrowserDownloadExportRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      upload: SignedObjectUploadTarget,
    })
    .strict(),
);
export type BrowserDownloadExportRequest = z.infer<typeof BrowserDownloadExportRequest>;

export const BrowserDownloadExportReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      sizeBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      sha256: sha256Hex,
      replayed: primitives.boolean,
    })
    .strict(),
);
export type BrowserDownloadExportReceipt = z.infer<typeof BrowserDownloadExportReceipt>;

/** Controller-private bounded wait for the same export operation. */
export const BrowserDownloadUploadRequest = /* @__PURE__ */ defineSchema(() =>
  BrowserDownloadExportRequest.extend({ waitMs: primitives.nonnegativeInteger.max(60_000) }),
);
export type BrowserDownloadUploadRequest = z.infer<typeof BrowserDownloadUploadRequest>;

export const BrowserDownloadUploadStatus = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      receipt: BrowserDownloadExportReceipt.nullable(),
      /** Bytes the upload has sent so far (a resent part counts again), when
       * the caller asked for progress and the upload is still running. */
      uploadedBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict(),
);
export type BrowserDownloadUploadStatus = z.infer<typeof BrowserDownloadUploadStatus>;

/** One browser recording as its controller reports it. */
export const BrowserRecordingSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: primitives.uuid,
      state: z.enum(["recording", "stopped"]),
      startedAt: primitives.string.datetime({ offset: true }),
      stoppedAt: primitives.string.datetime({ offset: true }).nullable(),
      stopReason: z.enum(["requested", "duration_limit", "size_limit", "session_ended"]).nullable(),
      durationMs: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      frameCount: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      frameBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      actionCount: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      bundle: z
        .object({
          sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
          sha256: sha256Hex,
        })
        .strict()
        .nullable(),
      streamError: z.string().max(2_048).nullable(),
    })
    .strict(),
);
export type BrowserRecordingSummary = z.infer<typeof BrowserRecordingSummary>;

export const BrowserRecordingStartRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ targetId: boundedOpaqueId }).strict(),
);
export type BrowserRecordingStartRequest = z.infer<typeof BrowserRecordingStartRequest>;

/** Controller-private, narrow object authority for uploading one stopped
 * recording's frame bundle. */
export const BrowserRecordingExportRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: primitives.uuid,
      upload: z
        .object({
          url: boundedHttpUrl,
          requiredHeaders: z.record(z.string().min(1).max(256), z.string().max(8_192)),
          expiresAt: primitives.string.datetime({ offset: true }),
        })
        .strict(),
    })
    .strict(),
);
export type BrowserRecordingExportRequest = z.infer<typeof BrowserRecordingExportRequest>;

export const BrowserRecordingExportReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: primitives.uuid,
      sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      sha256: sha256Hex,
    })
    .strict(),
);
export type BrowserRecordingExportReceipt = z.infer<typeof BrowserRecordingExportReceipt>;

/** Starts uploading a stopped recording's bundle, or joins the upload already
 * going to the same object, and waits at most `waitMs` for it to land. A slow
 * link keeps uploading in the background; the caller asks again. `replace`
 * uploads again even if an earlier upload to the same object finished, for a
 * caller that found that object gone. */
export const BrowserRecordingUploadRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: z.string().uuid(),
      upload: z
        .object({
          url: boundedHttpUrl,
          requiredHeaders: z.record(z.string().min(1).max(256), z.string().max(8_192)),
          expiresAt: z.string().datetime({ offset: true }),
        })
        .strict(),
      waitMs: z.number().int().min(0).max(60_000),
      replace: z.boolean().optional(),
    })
    .strict(),
);
export type BrowserRecordingUploadRequest = z.infer<typeof BrowserRecordingUploadRequest>;

export const BrowserRecordingUploadStatus = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: z.string().uuid(),
      state: z.enum(["uploading", "uploaded"]),
      sizeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      sha256: sha256Hex,
    })
    .strict(),
);
export type BrowserRecordingUploadStatus = z.infer<typeof BrowserRecordingUploadStatus>;

/** Stops a recording and saves it as an MP4 (plus its action log) in the
 * browser's source session workspace, published as a retained artifact. */
export const BrowserRecordingSaveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      /** Where the MP4 goes; the action log is saved beside it as .actions.json. */
      destinationPath: workspaceRelativeFilePath.optional(),
    })
    .strict(),
);
export type BrowserRecordingSaveRequest = z.infer<typeof BrowserRecordingSaveRequest>;

export const BrowserRecordingSaveResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recording: BrowserRecordingSummary,
      video: z
        .object({
          path: workspaceRelativeFilePath,
          artifactId: primitives.uuid,
          sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
          durationMs: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
          width: z.number().int().positive().max(100_000),
          height: z.number().int().positive().max(100_000),
          frameCount: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
        })
        .strict(),
      actionLogPath: workspaceRelativeFilePath,
    })
    .strict(),
);
export type BrowserRecordingSaveResponse = z.infer<typeof BrowserRecordingSaveResponse>;

/** A save still in progress (HTTP 202): `uploading` while the recording
 * moves off its browser host, `encoding` while the worker makes its video.
 * Repeat the same request, with the same operationId, after `retryAfterMs`. */
export const BrowserRecordingSaveProgress = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      // `saving`: the sandbox is still downloading the outputs into the
      // workspace or uploading the video as an artifact.
      state: z.enum(["uploading", "encoding", "saving"]),
      recording: BrowserRecordingSummary,
      retryAfterMs: z.number().int().positive().max(60_000),
    })
    .strict(),
);
export type BrowserRecordingSaveProgress = z.infer<typeof BrowserRecordingSaveProgress>;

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

export const BrowserLocator = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ref"), ref: boundedOpaqueId }).strict(),
    z
      .object({
        kind: z.literal("role"),
        role: z.string().min(1).max(256),
        name: z.string().max(8_192).optional(),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    // exact: the whole accessible name, ignoring case and spacing, as for
    // role. A label is always matched on its whole name.
    z
      .object({
        kind: z.literal("label"),
        text: z.string().min(1).max(8_192),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    z
      .object({
        kind: z.literal("text"),
        text: z.string().min(1).max(8_192),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    z
      .object({
        kind: z.literal("placeholder"),
        text: z.string().min(1).max(8_192),
      })
      .strict(),
    z.object({ kind: z.literal("test_id"), value: z.string().min(1).max(2_048) }).strict(),
    z.object({ kind: z.literal("css"), selector: z.string().min(1).max(8_192) }).strict(),
  ]),
);
export type BrowserLocator = z.infer<typeof BrowserLocator>;

/** Cheap causal state for a target. This is intentionally independent of an
 * accessibility observation, which can require a full tree for every frame. */
export const BrowserTargetState = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      targetGeneration: opaqueGeneration,
      documentGeneration: opaqueGeneration.nullable(),
      frameId: opaqueGeneration.nullable(),
    })
    .strict(),
);
export type BrowserTargetState = z.infer<typeof BrowserTargetState>;

export const BrowserDomSafeAttribute = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "href",
    "src",
    "alt",
    "title",
    "role",
    "aria-label",
    "aria-expanded",
    "aria-checked",
    "aria-selected",
    "placeholder",
    "type",
    "name",
    "data-testid",
  ]),
);
export type BrowserDomSafeAttribute = z.infer<typeof BrowserDomSafeAttribute>;

export const BrowserDomReadSelector = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(8_192)
    .regex(/^[A-Za-z0-9_#.,\s>*-]+$/u),
);

/** DOM extraction avoids content-matching locators, which can probe redacted text. */
export const BrowserDomReadLocator = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ref"), ref: boundedOpaqueId }).strict(),
    z.object({ kind: z.literal("placeholder"), text: z.string().min(1).max(8_192) }).strict(),
    z.object({ kind: z.literal("test_id"), value: z.string().min(1).max(2_048) }).strict(),
    z.object({ kind: z.literal("css"), selector: BrowserDomReadSelector }).strict(),
  ]),
);
export type BrowserDomReadLocator = z.infer<typeof BrowserDomReadLocator>;

const BrowserDomReadFence = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedTargetGeneration: opaqueGeneration,
    expectedDocumentGeneration: opaqueGeneration,
    expectedFrameId: opaqueGeneration,
  }),
);

/** A fixed, read-only query. The caller never supplies executable JavaScript.
 * CSS reads accept only simple tag, class, id, descendant, and child selectors
 * so predicate queries cannot probe protected attribute values. CSS count is
 * scoped to the target's main document; child frames and shadow roots are not
 * part of its count. */
export const BrowserDomReadRequest = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    BrowserDomReadFence.extend({
      kind: z.literal("element"),
      locator: BrowserDomReadLocator,
      attributes: z.array(BrowserDomSafeAttribute).max(13).optional(),
      maxChars: z.number().int().min(1).max(32_768).optional(),
      /** Characters of the element's text and value to skip, to read on
       * past a truncated read. */
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    }).strict(),
    BrowserDomReadFence.extend({
      kind: z.literal("count"),
      selector: BrowserDomReadSelector,
    }).strict(),
  ]),
);
export type BrowserDomReadRequest = z.infer<typeof BrowserDomReadRequest>;

export const BrowserDomReadResponse = /* @__PURE__ */ defineSchema(() =>
  BrowserTargetState.extend({
    kind: z.enum(["element", "count"]),
    count: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
    text: z.string().max(32_768).nullable().optional(),
    value: z.string().max(32_768).nullable().optional(),
    attributes: z
      .partialRecord(BrowserDomSafeAttribute, z.string().max(32_768).nullable())
      .optional(),
    redacted: z.enum(["password", "payment", "private", "policy"]).nullable().optional(),
    truncated: primitives.boolean,
  }).strict(),
);
export type BrowserDomReadResponse = z.infer<typeof BrowserDomReadResponse>;

/** Provider-neutral locator for native accessibility trees. Native automation
 * identifiers are intentionally distinct from DOM selectors/test ids: AX,
 * AT-SPI, and UIA adapters resolve them inside the exact observed target. */
export const ComputerLocator = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ref"), ref: boundedOpaqueId }).strict(),
    z
      .object({
        kind: z.literal("role"),
        role: z.string().min(1).max(256),
        name: z.string().max(8_192).optional(),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    z
      .object({
        kind: z.literal("label"),
        text: z.string().min(1).max(8_192),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    z
      .object({
        kind: z.literal("text"),
        text: z.string().min(1).max(8_192),
        exact: primitives.optionalBoolean,
      })
      .strict(),
    z
      .object({
        kind: z.literal("identifier"),
        value: z.string().min(1).max(2_048),
      })
      .strict(),
  ]),
);
export type ComputerLocator = z.infer<typeof ComputerLocator>;

/** Web-platform permissions which a browser can set for the exact top-level
 * origin currently fenced by a BrowserActionCommand (attached Chrome: camera,
 * microphone, geolocation and notifications only). Names remain
 * provider-neutral; drivers map them to their native permission descriptors. */
export const BrowserPermission = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "geolocation",
    "notifications",
    "camera",
    "microphone",
    "midi",
    "midi_sysex",
    "sensors",
    "idle_detection",
    "local_fonts",
    "window_management",
  ]),
);
export type BrowserPermission = z.infer<typeof BrowserPermission>;

export const BrowserPermissionSetting = /* @__PURE__ */ defineSchema(() =>
  z.enum(["granted", "denied", "prompt"]),
);
export type BrowserPermissionSetting = z.infer<typeof BrowserPermissionSetting>;

/**
 * The longest one browser wait action may wait. The attached-browser bridge
 * answers each request within two minutes, so a longer wait is several waits.
 */
export const BROWSER_WAIT_MAX_MS = 120_000;

const browserActionVariants = [
  z.object({ type: z.literal("navigate"), url: boundedUrl }).strict(),
  z.object({ type: z.literal("history"), direction: z.enum(["back", "forward"]) }).strict(),
  z.object({ type: z.literal("activate") }).strict(),
  z
    .object({
      type: z.literal("viewport"),
      width: z.number().int().min(240).max(4_096),
      height: z.number().int().min(240).max(4_096),
      mobile: primitives.boolean,
      deviceScaleFactor: z.number().min(0.5).max(4).optional(),
      /** Fit a viewer panel without replacing an explicitly set viewport. */
      mode: z.literal("fit").optional(),
    })
    .strict(),
  /** Ends viewport emulation: the tab returns to the window's own size and scale. */
  z.object({ type: z.literal("viewport_reset") }).strict(),
  z
    .object({
      type: z.literal("click"),
      locator: BrowserLocator,
      button: z.enum(["left", "right", "middle"]).optional(),
    })
    .strict(),
  z.object({ type: z.literal("double_click"), locator: BrowserLocator }).strict(),
  z.object({ type: z.literal("hover"), locator: BrowserLocator }).strict(),
  z
    .object({
      type: z.literal("fill"),
      locator: BrowserLocator,
      value: z.string().max(1_000_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("type"),
      locator: BrowserLocator.optional(),
      text: z.string().max(1_000_000),
      /** `insert` (default) inserts the text in one input event. `keys`
       * dispatches one key press per character, for split one-time-code boxes
       * and other pages that only listen for keydown. */
      mode: z.enum(["insert", "keys"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("press"),
      locator: BrowserLocator.optional(),
      key: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal("select"),
      locator: BrowserLocator,
      values: z.array(z.string().max(8_192)).min(1).max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal("check"),
      locator: BrowserLocator,
      checked: primitives.boolean,
    })
    .strict(),
  z
    .object({
      type: z.literal("scroll"),
      locator: BrowserLocator.optional(),
      deltaX: z.number().finite(),
      deltaY: z.number().finite(),
    })
    .strict(),
  z
    .object({
      type: z.literal("drag"),
      from: BrowserLocator,
      to: BrowserLocator,
    })
    .strict(),
  z
    .object({
      type: z.literal("pointer"),
      action: z.enum(["click", "double_click", "move", "scroll", "drag"]),
      x: z.number().finite().nonnegative().max(1_000_000),
      y: z.number().finite().nonnegative().max(1_000_000),
      endX: z.number().finite().nonnegative().max(1_000_000).optional(),
      endY: z.number().finite().nonnegative().max(1_000_000).optional(),
      deltaX: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
      deltaY: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
      button: z.enum(["left", "right", "middle"]).optional(),
      clickCount: z.union([z.literal(1), z.literal(2)]).optional(),
    })
    .strict()
    .superRefine((action, context) => {
      const hasEnd = action.endX !== undefined || action.endY !== undefined;
      const hasDelta = action.deltaX !== undefined || action.deltaY !== undefined;
      if (action.action === "drag" && (action.endX === undefined || action.endY === undefined)) {
        context.addIssue({
          code: "custom",
          message: "pointer drag requires endX and endY",
        });
      }
      if (action.action !== "drag" && hasEnd) {
        context.addIssue({
          code: "custom",
          message: "pointer end coordinates require drag",
        });
      }
      if (
        action.action === "scroll" &&
        action.deltaX === undefined &&
        action.deltaY === undefined
      ) {
        context.addIssue({
          code: "custom",
          message: "pointer scroll requires a delta",
        });
      }
      if (action.action !== "scroll" && hasDelta) {
        context.addIssue({
          code: "custom",
          message: "pointer deltas require scroll",
        });
      }
      if (action.action !== "click" && action.clickCount !== undefined) {
        context.addIssue({
          code: "custom",
          message: "pointer clickCount requires click",
        });
      }
    }),
  z
    .object({
      type: z.literal("handle_dialog"),
      response: z.enum(["accept", "dismiss"]),
      promptText: z.string().max(32_768).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("upload"),
      locator: BrowserLocator,
      workspaceFileIds: z.array(primitives.uuid).min(1).max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal("clipboard"),
      operation: z.enum(["write", "clear", "copy", "paste"]),
      text: primitives.string
        .max(INTERACTION_MAX_CLIPBOARD_BYTES)
        .refine(
          (value) => new TextEncoder().encode(value).byteLength <= INTERACTION_MAX_CLIPBOARD_BYTES,
          { message: "browser clipboard text exceeds its UTF-8 byte envelope" },
        )
        .optional(),
      locator: BrowserLocator.optional(),
      content: z.enum(["selection", "value", "text"]).optional(),
    })
    .strict()
    .superRefine((action, context) => {
      if (action.operation === "write") {
        if (action.text === undefined) {
          context.addIssue({
            code: "custom",
            path: ["text"],
            message: "clipboard write requires text",
          });
        }
        if (action.locator !== undefined || action.content !== undefined) {
          context.addIssue({
            code: "custom",
            message: "clipboard write accepts only text",
          });
        }
        return;
      }
      if (action.operation === "clear") {
        if (
          action.text !== undefined ||
          action.locator !== undefined ||
          action.content !== undefined
        ) {
          context.addIssue({
            code: "custom",
            message: "clipboard clear accepts no payload",
          });
        }
        return;
      }
      if (action.operation === "copy") {
        if (action.text !== undefined) {
          context.addIssue({
            code: "custom",
            path: ["text"],
            message: "clipboard copy does not accept text",
          });
        }
        if (action.content !== undefined && action.content !== "selection" && !action.locator) {
          context.addIssue({
            code: "custom",
            path: ["locator"],
            message: "copying element value or text requires a locator",
          });
        }
        return;
      }
      if (action.content !== undefined) {
        context.addIssue({
          code: "custom",
          path: ["content"],
          message: "clipboard paste does not accept content",
        });
      }
    }),
  z
    .object({
      type: z.literal("permission"),
      permission: BrowserPermission,
      setting: BrowserPermissionSetting,
    })
    .strict(),
  z
    .object({
      type: z.literal("wait"),
      condition: z.enum(["load", "network_idle", "visible", "hidden"]),
      locator: BrowserLocator.optional(),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(BROWSER_WAIT_MAX_MS)
        .optional()
        .describe(
          "Up to 120000 (2 minutes); default 30000. To wait longer, for example while a person approves a sign-in on their phone, wait again.",
        ),
    })
    .strict(),
] as const;

export const BrowserAction = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", browserActionVariants),
);
export type BrowserAction = z.infer<typeof BrowserAction>;

export const BrowserActionBatch = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("batch"),
      actions: z.array(BrowserAction).min(1).max(INTERACTION_MAX_ACTIONS_PER_BATCH),
      /** Revalidate the original document before each action; never follow navigation. */
      fenceEachAction: z.literal(true).optional(),
    })
    .strict()
    .superRefine((batch, context) => {
      const fileIds = new Set(
        batch.actions.flatMap((action) =>
          action.type === "upload" ? action.workspaceFileIds : [],
        ),
      );
      if (fileIds.size > INTERACTION_MAX_WORKSPACE_FILES_PER_COMMAND) {
        context.addIssue({
          code: "custom",
          path: ["actions"],
          message: "browser action references too many workspace files",
        });
      }
    }),
);
export type BrowserActionBatch = z.infer<typeof BrowserActionBatch>;

/** Secret-safe projection of a connected-machine control failure carried in a
 * standard API error envelope. The outer envelope owns HTTP status, retryability,
 * and public request correlation; this preserves the exact failing control class
 * and optional inner request id without exposing subjects, local paths, or tokens. */
export const InteractionControlFailureCode = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "unknown",
    "unsupported",
    "os",
    "not_found",
    "consent_required",
    "timeout",
    "draining",
    "protocol",
    "stream",
    "agent_offline",
    "fenced",
    "payload_too_large",
  ]),
);
export type InteractionControlFailureCode = z.infer<typeof InteractionControlFailureCode>;

export const InteractionControlFailureDetails = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      interactionLayer: z.literal("connected_machine"),
      interactionSurface: z.enum(["browser", "computer"]),
      controlFailureCode: InteractionControlFailureCode,
      controlRequestId: z
        .string()
        .min(1)
        .max(128)
        .regex(/^[A-Za-z0-9._:-]+$/u)
        .optional(),
    })
    .strict(),
);
export type InteractionControlFailureDetails = z.infer<typeof InteractionControlFailureDetails>;

export const InteractionError = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      code: z.enum([
        "resource_not_found",
        "resource_unavailable",
        "controller_stale",
        "target_not_found",
        "target_stale",
        "observation_stale",
        "document_stale",
        "frame_stale",
        "locator_not_found",
        "locator_ambiguous",
        "unsupported",
        "permission_denied",
        "machine_locked",
        "capacity_exhausted",
        "attempt_stale",
        "operation_conflict",
        "outcome_unknown",
        "invalid_action",
        "timeout",
        "tab_not_responding",
        "tab_crashed",
        "controller_lost",
        "driver_failed",
      ]),
      message: z.string().min(1).max(8_192),
      retryable: primitives.boolean,
      details: z.record(z.string().max(256), z.json()).optional(),
    })
    .strict(),
);
export type InteractionError = z.infer<typeof InteractionError>;

/**
 * Why a website the browser was asked to load failed, when the failure is on
 * the website's side rather than the browser's or its controller's: its server
 * did not answer, its name did not resolve, the connection to it failed, its
 * TLS certificate or handshake failed, or it answered with a response the
 * browser could not use.
 */
export const INTERACTION_DESTINATION_FAILURE_REASONS = [
  "destination_not_answered",
  "destination_name_not_resolved",
  "destination_connection_failed",
  "destination_tls_failed",
  "destination_response_invalid",
] as const;
export type InteractionDestinationFailureReason =
  (typeof INTERACTION_DESTINATION_FAILURE_REASONS)[number];

/**
 * Operator-only classification of why an interaction failed or ended with an
 * unknown outcome, for metrics and logs. A controller sends it beside, never
 * inside, the interaction error, so callers and models are shown the same
 * error with or without it. This can identify an unmet visibility condition,
 * a destination-side reason, or the specific error behind `outcome_unknown` (an action that
 * failed with `timeout` after it had already sent input, say).
 */
export type InteractionFailureReason =
  | InteractionError["code"]
  | "locator_condition_unmet"
  | InteractionDestinationFailureReason;

const INTERACTION_FAILURE_REASONS: ReadonlySet<string> = new Set<string>([
  ...InteractionError.shape.code.options,
  "locator_condition_unmet",
  ...INTERACTION_DESTINATION_FAILURE_REASONS,
]);

/** Validates a failure reason received from another process. */
export function parseInteractionFailureReason(value: unknown): InteractionFailureReason | null {
  return typeof value === "string" && INTERACTION_FAILURE_REASONS.has(value)
    ? (value as InteractionFailureReason)
    : null;
}

/** Upper bound on distinct secret references one interaction command may carry. */
export const INTERACTION_MAX_SECRET_VALUES = 64;

/** Controller-private plaintext for the `{{secret:…}}` references in one
 * interaction command, keyed by `referenceKey(reference)`. TOTP references
 * carry the code computed at dispatch, never the seed. */
export const InteractionSecretValues = /* @__PURE__ */ defineSchema(() =>
  z
    .record(z.string().min(1).max(4_096), z.string().max(1_000_000))
    .refine((values) => Object.keys(values).length <= INTERACTION_MAX_SECRET_VALUES, {
      message: "too many secret values",
    }),
);
export type InteractionSecretValues = z.infer<typeof InteractionSecretValues>;

export const BrowserActionCommand = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      expectedTargetGeneration: opaqueGeneration,
      expectedDocumentGeneration: opaqueGeneration.nullable(),
      expectedFrameId: opaqueGeneration.nullable(),
      actor: InteractionActor,
      /** Human live-control surfaces already receive the resulting pixels. They
       * may omit the expensive semantic snapshot; agent actions keep it. The
       * negotiated input mode only observes a focused native dropdown after a
       * pointer click, and otherwise returns no observation. */
      observationMode: z.enum(["full", "none", "input"]).optional(),
      action: z.union([BrowserAction, BrowserActionBatch]),
      /** Controller-private plaintext for `{{secret:…}}` references in the
       * action, keyed by `referenceKey`. Never part of a public request, the
       * command digest, the operation journal, a receipt or a log. */
      secretValues: InteractionSecretValues.optional(),
    })
    .strict(),
);
export type BrowserActionCommand = z.infer<typeof BrowserActionCommand>;

/** Controller-private authority used to materialize immutable workspace files
 * beside a BrowserSession before an upload action dispatches. Signed URLs and
 * placement paths never appear in the public BrowserAction or its receipt. */
export const BrowserWorkspaceFileAuthority = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      fileId: primitives.uuid,
      safeFilename: z.string().min(1).max(240).refine(isPortableUploadFilename, {
        message: "safe filename must be one portable path segment",
      }),
      sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      sha256: sha256Hex.nullable(),
      download: z
        .object({
          url: boundedHttpUrl,
          expiresAt: primitives.string.datetime({ offset: true }),
        })
        .strict(),
    })
    .strict(),
);
export type BrowserWorkspaceFileAuthority = z.infer<typeof BrowserWorkspaceFileAuthority>;

/** A file name a controller can write on any platform as one path segment,
 * with letters of every script (`Rørføring – rev A (2).pdf`): no path
 * separator, control character or character Windows forbids, not `.` or `..`,
 * and at most 240 UTF-8 bytes. */
export function isPortableUploadFilename(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !/[\u0000-\u001f\u007f/\\<>:"|?*]/u.test(value) &&
    new TextEncoder().encode(value).byteLength <= 240
  );
}

export const BrowserWorkspaceFileStageRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      files: z.array(BrowserWorkspaceFileAuthority).min(1).max(100),
    })
    .strict()
    .superRefine((request, context) => {
      const seen = new Set<string>();
      for (const [index, file] of request.files.entries()) {
        if (seen.has(file.fileId)) {
          context.addIssue({
            code: "custom",
            path: ["files", index, "fileId"],
            message: "workspace file authority is duplicated",
          });
        }
        seen.add(file.fileId);
      }
    }),
);
export type BrowserWorkspaceFileStageRequest = z.infer<typeof BrowserWorkspaceFileStageRequest>;

export const BrowserWorkspaceFileStageResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      fileIds: z.array(primitives.uuid).min(1).max(100),
      replayed: primitives.boolean,
    })
    .strict(),
);
export type BrowserWorkspaceFileStageResponse = z.infer<typeof BrowserWorkspaceFileStageResponse>;

/** Starts staging workspace files beside a BrowserSession, or joins the
 * staging already running for the same operation, and waits at most `waitMs`
 * for it to finish. A large file keeps copying in the background while the
 * caller asks again. */
export const BrowserWorkspaceFileStagingRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      stage: BrowserWorkspaceFileStageRequest,
      waitMs: primitives.nonnegativeInteger.max(60_000),
    })
    .strict(),
);
export type BrowserWorkspaceFileStagingRequest = z.infer<typeof BrowserWorkspaceFileStagingRequest>;

export const BrowserWorkspaceFileStagingStatus = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      state: z.enum(["staging", "staged"]),
      receivedBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      totalBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      /** Present once staged. */
      response: BrowserWorkspaceFileStageResponse.nullable(),
    })
    .strict(),
);
export type BrowserWorkspaceFileStagingStatus = z.infer<typeof BrowserWorkspaceFileStagingStatus>;

export const InteractionOperationState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["prepared", "dispatched", "completed", "failed", "outcome_unknown"]),
);
export type InteractionOperationState = z.infer<typeof InteractionOperationState>;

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
      manifestDigest: sha256Hex,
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
          digest: sha256Hex,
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
            .object({ operationId: primitives.uuid, manifestDigest: sha256Hex })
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
      manifestDigest: sha256Hex,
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

export const InteractionFrameStreamOptions = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      format: z.enum(["jpeg", "png"]).optional(),
      quality: z.number().int().min(1).max(100).optional(),
      maxWidth: z.number().int().min(1).max(4_096).optional(),
      maxHeight: z.number().int().min(1).max(4_096).optional(),
      everyNthFrame: z.number().int().min(1).max(60).optional(),
    })
    .strict(),
);
export type InteractionFrameStreamOptions = z.infer<typeof InteractionFrameStreamOptions>;

export const BrowserFrameStreamOptions = InteractionFrameStreamOptions;
export type BrowserFrameStreamOptions = z.infer<typeof BrowserFrameStreamOptions>;

/** Placement-neutral controller attachment. Browser and Computer viewers use
 * the same authenticated transport shape while negotiating distinct stream
 * protocols and resource generations. */
const DirectInteractionFrameStreamAttachment = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.literal("direct_websocket"),
      url: boundedUrl,
      protocols: z.array(z.string().min(1).max(2_048)).length(2),
    })
    .strict(),
);

/** Native tunnels offer `binary` + RFB + bearer (3). Docker hides those on the
 * API interaction frame-proxy, so the viewer sees `binary` + the proxy grant
 * (2). */
const DirectComputerRfbAttachment = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.literal("direct_rfb"),
      url: boundedUrl,
      protocols: z.array(z.string().min(1).max(2_048)).min(2).max(3),
      /** Absent on an older API means pixel viewing only. */
      inputAllowed: primitives.boolean.default(false),
    })
    .strict(),
);

function relayInteractionFrameStreamAttachment<const Kind extends 3 | 4>(kind: Kind) {
  return z
    .object({
      kind: z.literal("relay"),
      url: boundedUrl,
      token: z.string().min(32).max(8_192),
      channel: z
        .object({
          channelId: boundedOpaqueId,
          workspaceId: primitives.uuid,
          agentId: boundedOpaqueId,
          kind: z.literal(kind),
          port: z.number().int().min(1).max(65_535),
        })
        .strict(),
    })
    .strict();
}

export const BrowserFrameStreamAttachment = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    DirectInteractionFrameStreamAttachment,
    relayInteractionFrameStreamAttachment(3),
  ]),
);
export type BrowserFrameStreamAttachment = z.infer<typeof BrowserFrameStreamAttachment>;

export const ComputerFrameStreamAttachment = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    DirectInteractionFrameStreamAttachment,
    DirectComputerRfbAttachment,
    relayInteractionFrameStreamAttachment(4),
  ]),
);
export type ComputerFrameStreamAttachment = z.infer<typeof ComputerFrameStreamAttachment>;

export const InteractionFrameStreamAttachment = /* @__PURE__ */ defineSchema(() =>
  z.union([BrowserFrameStreamAttachment, ComputerFrameStreamAttachment]),
);
export type InteractionFrameStreamAttachment = z.infer<typeof InteractionFrameStreamAttachment>;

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

/** Human/API action request. The API supplies resource/controller/actor fields
 * from authenticated durable authority before dispatching the canonical
 * BrowserActionCommand to the placement. */
export const BrowserActionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      targetId: boundedOpaqueId,
      // Omitted fences mean "the target's current state at dispatch": the API
      // reads them from the live controller in the same request.
      expectedTargetGeneration: opaqueGeneration.optional(),
      expectedDocumentGeneration: opaqueGeneration.nullable().optional(),
      expectedFrameId: opaqueGeneration.nullable().optional(),
      observationMode: z.enum(["full", "none", "input"]).default("full"),
      action: z.union([BrowserAction, BrowserActionBatch]),
    })
    .strict(),
);
export type BrowserActionRequest = z.infer<typeof BrowserActionRequest>;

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

/**
 * The longest a browser is kept after its last use while an agent session
 * using it is still working (a turn in progress) or deliberately waits (an
 * armed input wait). A browser normally stops after a few unused minutes;
 * such a session keeps it, page state and all, until it stops working and
 * waiting (a wait ends at its deadline) or this long after the browser's last
 * use, whichever comes first. Anchoring the cap on the last use means a long
 * turn or repeated waits cannot keep a browser nobody uses.
 */
export const BROWSER_WAIT_HOLD_MAX_MS = 60 * 60_000;

const resolvedTargetRole = /* @__PURE__ */ defineSchema(() => z.string().min(1).max(64));
const resolvedTargetText = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString.max(INTERACTION_MAX_RESOLVED_TARGET_TEXT),
);

/** The element one locator of an action resolved to, captured before input.
 * `container` is the nearest dialog, landmark, menu or toolbar around it, so a
 * reader can tell a dialog's "Close" from a page header's "Close". */
export const BrowserActionResolvedTarget = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      actionIndex: z
        .number()
        .int()
        .min(0)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH - 1),
      ref: boundedOpaqueId.nullable(),
      role: resolvedTargetRole,
      name: resolvedTargetText.nullable(),
      container: z
        .object({
          role: resolvedTargetRole,
          name: resolvedTargetText.nullable(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
);
export type BrowserActionResolvedTarget = z.infer<typeof BrowserActionResolvedTarget>;

/** Query parameter by which a caller asks a browser controller to include
 * `targets` in an action receipt. Controllers that predate the field ignore it,
 * and callers that do not send it receive receipts without the field. */
export const BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER = "receiptTargets";

/** Query parameter by which a caller tells a browser controller it can take
 * a created session with no observation (`observation: null`): one that
 * continued in the person's own browser with no tab of its own. Controllers
 * that predate it ignore it; callers that do not send it get a new tab. */
export const BROWSER_SESSION_NO_OBSERVATION_PARAMETER = "acceptsNoObservation";

/** Something an action did that its completed state alone does not say. A
 * `network_busy` note is a network_idle wait on a page that loaded but whose
 * network never went quiet (it keeps polling or holds requests open): the wait
 * ended at its timeout and the action still completed; or one that ended
 * without waiting for requests still unanswered after a long-poll cutoff. An
 * `observation_unavailable` note is on a completed action after which the
 * page could not be read, so its receipt carries no observation although one
 * was asked for. `message` says which in plain words. */
export const BrowserActionNote = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      actionIndex: z
        .number()
        .int()
        .min(0)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH - 1),
      kind: z.enum(["network_busy", "observation_unavailable"]),
      message: primitives.nonEmptyString.max(1_024),
    })
    .strict(),
);
export type BrowserActionNote = z.infer<typeof BrowserActionNote>;

/** Query parameter by which a caller asks a browser controller to include
 * `notes` in an action receipt. Controllers that predate the field ignore it,
 * and callers that do not send it receive receipts without the field. Its
 * value is the newest note version the caller parses (see
 * BROWSER_ACTION_NOTE_KIND_VERSIONS). */
export const BROWSER_ACTION_RECEIPT_NOTES_PARAMETER = "receiptNotes";

/** The receipt-notes version that introduced each note kind. A controller
 * returns a note only to a caller that asked with at least that version,
 * because receipts are parsed strictly and an older caller would reject a
 * kind it does not know. */
export const BROWSER_ACTION_NOTE_KIND_VERSIONS = {
  network_busy: 1,
  observation_unavailable: 2,
} as const satisfies Record<BrowserActionNote["kind"], number>;

/** The newest receipt-notes version; callers send it as the value of
 * BROWSER_ACTION_RECEIPT_NOTES_PARAMETER. */
export const BROWSER_ACTION_RECEIPT_NOTES_VERSION = 2;

/** Query parameter (value "1") by which a caller asks a browser controller
 * for BrowserObservation.notice on the observation it returns: from an
 * observation, a tab selection, or an action's receipt. A notice is given
 * once, to the first caller that asks, so only the agent's own tools ask; a
 * person's viewer and other readers neither receive nor use one up.
 * Controllers that predate the field ignore the parameter, and callers that
 * do not send it never receive the field. */
export const BROWSER_OBSERVATION_NOTICES_PARAMETER = "notices";

/** Query parameter (value "1") by which a caller asks a browser controller to
 * include the operator-only `failureReason` (see InteractionFailureReason) in
 * an action receipt it returns. It is not part of BrowserActionReceipt: the
 * caller removes it before parsing the receipt and never passes it on.
 * Controllers that predate it ignore the parameter, and callers that do not
 * send it never receive the field. */
export const BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER = "receiptFailureReason";

export const BrowserActionReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      state: InteractionOperationState,
      dispatchedAt: primitives.string.datetime({ offset: true }).nullable(),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
      observation: BrowserObservation.nullable(),
      error: InteractionError.nullable(),
      /** Elements resolved by locators, in dispatch order. Present only when the
       * controller supports it and the caller asked for it; never persisted in
       * the controller's operation journal, so an idempotent replay omits it. */
      targets: z
        .array(BrowserActionResolvedTarget)
        .max(INTERACTION_MAX_RESOLVED_ACTION_TARGETS)
        .optional(),
      /** Per-action notes, in dispatch order (see BrowserActionNote). Present
       * only when the controller supports it and the caller asked for it;
       * never persisted in the controller's operation journal. */
      notes: z.array(BrowserActionNote).max(INTERACTION_MAX_ACTIONS_PER_BATCH).optional(),
    })
    .strict()
    .superRefine((receipt, context) => {
      if (receipt.state === "completed" && (receipt.error !== null || receipt.settledAt === null)) {
        context.addIssue({
          code: "custom",
          message: "completed receipt must settle without error",
        });
      }
      if (
        (receipt.state === "failed" || receipt.state === "outcome_unknown") &&
        (receipt.error === null || receipt.settledAt === null)
      ) {
        context.addIssue({
          code: "custom",
          message: "terminal error receipt requires error and time",
        });
      }
      if (receipt.state === "dispatched" && receipt.dispatchedAt === null) {
        context.addIssue({
          code: "custom",
          message: "dispatched receipt requires dispatch time",
        });
      }
    }),
);
export type BrowserActionReceipt = z.infer<typeof BrowserActionReceipt>;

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

/** Module-private: ComputerAction keeps these variants inline in the public
 * API surface; the batch reuses them. */
const ComputerSemanticAction = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("semantic"),
      locator: ComputerLocator,
      action: z.enum([
        "invoke",
        "focus",
        "set_value",
        "increment",
        "decrement",
        "select",
        "deselect",
        "expand",
        "collapse",
        "show_menu",
        "scroll_into_view",
      ]),
      value: z
        .union([z.string().max(1_000_000), z.number().finite(), primitives.boolean])
        .optional(),
    })
    .strict()
    .superRefine((action, context) => {
      if ((action.action === "set_value") !== (action.value !== undefined)) {
        context.addIssue({
          code: "custom",
          path: ["value"],
          message: "value is required exactly for set_value",
        });
      }
    }),
);

const ComputerKeyboardAction = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("keyboard"),
      action: z.enum(["type", "press"]),
      value: z.string().max(1_000_000),
    })
    .strict(),
);

export const ComputerAction = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [
    ComputerSemanticAction,
    z
      .object({
        type: z.literal("pointer"),
        frameId: opaqueGeneration,
        action: z.enum(["click", "double_click", "move", "scroll", "drag"]),
        x: z.number().finite(),
        y: z.number().finite(),
        endX: z.number().finite().optional(),
        endY: z.number().finite().optional(),
        deltaX: z.number().finite().optional(),
        deltaY: z.number().finite().optional(),
        button: z.enum(["left", "right", "middle"]).optional(),
        clickCount: z.union([z.literal(1), z.literal(2)]).optional(),
        continuationOfOperationId: primitives.optionalUuid,
      })
      .strict()
      .superRefine((action, context) => {
        const hasEnd = action.endX !== undefined || action.endY !== undefined;
        const hasDelta = action.deltaX !== undefined || action.deltaY !== undefined;
        if (action.action !== "click" && action.clickCount !== undefined) {
          context.addIssue({
            code: "custom",
            message: "pointer clickCount requires click",
          });
        }
        if ((action.clickCount === 2) !== (action.continuationOfOperationId !== undefined)) {
          context.addIssue({
            code: "custom",
            path: ["continuationOfOperationId"],
            message:
              'clickCount 2 and continuationOfOperationId go together: continuationOfOperationId names the earlier click that clickCount 2 turns into a double-click; to double-click in one action, use action "double_click" instead',
          });
        }
        if (action.action === "drag" && (action.endX === undefined || action.endY === undefined)) {
          context.addIssue({
            code: "custom",
            message: "pointer drag requires endX and endY",
          });
        }
        if (action.action !== "drag" && hasEnd) {
          context.addIssue({
            code: "custom",
            message: "pointer end coordinates require drag",
          });
        }
        if (
          action.action === "scroll" &&
          action.deltaX === undefined &&
          action.deltaY === undefined
        ) {
          context.addIssue({
            code: "custom",
            message: "pointer scroll requires a delta",
          });
        }
        if (action.action !== "scroll" && hasDelta) {
          context.addIssue({
            code: "custom",
            message: "pointer deltas require scroll",
          });
        }
      }),
    ComputerKeyboardAction,
    z
      .object({
        type: z.literal("clipboard"),
        operation: z.enum(["write", "clear", "copy", "paste"]),
        text: primitives.string
          .max(INTERACTION_MAX_CLIPBOARD_BYTES)
          .refine(
            (value) =>
              new TextEncoder().encode(value).byteLength <= INTERACTION_MAX_CLIPBOARD_BYTES,
            { message: "computer clipboard text exceeds its UTF-8 byte envelope" },
          )
          .optional(),
      })
      .strict()
      .superRefine((action, context) => {
        if ((action.operation === "write") !== (action.text !== undefined)) {
          context.addIssue({
            code: "custom",
            path: ["text"],
            message: "computer clipboard text is required exactly for write",
          });
        }
      }),
    z.object({ type: z.literal("focus"), targetId: boundedOpaqueId }).strict(),
    z
      .object({
        type: z.literal("launch"),
        applicationId: z.string().min(1).max(1_024),
      })
      .strict(),
  ]),
);
export type ComputerAction = z.infer<typeof ComputerAction>;

/** Semantic and keyboard actions run in order on one target as one
 * operation: each acts on the state the one before it left, the batch stops at
 * the first failure, and the receipt observes the target once, after the last
 * action. Pointer actions need one exact screenshot's pixels, so they are not
 * batched. Sent only to a session whose capabilities include actionBatches. */
export const ComputerActionBatch = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("batch"),
      actions: z
        .array(z.discriminatedUnion("type", [ComputerSemanticAction, ComputerKeyboardAction]))
        .min(1)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH),
    })
    .strict(),
);
export type ComputerActionBatch = z.infer<typeof ComputerActionBatch>;

/** What an action request may carry: any ComputerAction, or a batch. A named
 * superset of ComputerAction, so adding the batch is an additive request
 * change. */
export const ComputerActionRequestAction = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [...ComputerAction.options, ComputerActionBatch]),
);
export type ComputerActionRequestAction = z.infer<typeof ComputerActionRequestAction>;

export const ComputerActionCommand = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      expectedTargetGeneration: opaqueGeneration,
      expectedObservationId: boundedOpaqueId.nullable(),
      expectedFrameId: opaqueGeneration.nullable(),
      actor: InteractionActor,
      action: z.union([ComputerAction, ComputerActionBatch]),
      /** Controller-private; see BrowserActionCommand.secretValues. */
      secretValues: InteractionSecretValues.optional(),
    })
    .strict()
    .superRefine((command, context) => {
      if (
        (command.action.type === "batch" ? command.action.actions : [command.action]).some(
          (action) => action.type === "semantic" && action.locator.kind === "ref",
        ) &&
        command.expectedObservationId === null
      ) {
        context.addIssue({
          code: "custom",
          path: ["expectedObservationId"],
          message: "semantic ref actions require expectedObservationId",
        });
      }
      if (command.action.type === "pointer") {
        if (command.action.continuationOfOperationId === command.operationId) {
          context.addIssue({
            code: "custom",
            path: ["action", "continuationOfOperationId"],
            message: "a click cannot continue its own operation",
          });
        }
        if (command.expectedFrameId !== command.action.frameId) {
          context.addIssue({
            code: "custom",
            path: ["expectedFrameId"],
            message: "pointer action frameId must match expectedFrameId",
          });
        }
      } else if (command.expectedFrameId !== null) {
        context.addIssue({
          code: "custom",
          path: ["expectedFrameId"],
          message: "expectedFrameId is only valid for pointer actions",
        });
      }
    }),
);
export type ComputerActionCommand = z.infer<typeof ComputerActionCommand>;

/** An action whose locator named a pressable control by role and name, when
 * nothing of that role had the name and the one control of a role pressed
 * alike (a button for a link, or a link for a button) with that exact name
 * was used instead. */
export const ComputerActionRoleStandIn = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      actionIndex: z
        .number()
        .int()
        .min(0)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH - 1),
      /** The role the locator named. */
      requestedRole: resolvedTargetRole,
      /** The role of the element used. */
      role: resolvedTargetRole,
      name: resolvedTargetText,
    })
    .strict(),
);
export type ComputerActionRoleStandIn = z.infer<typeof ComputerActionRoleStandIn>;

/** Query parameter by which a caller asks a computer controller to include
 * `roleStandIns` in an action receipt. Controllers that predate the field
 * ignore it, and callers that do not send it receive receipts without it. */
export const COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER = "receiptRoleStandIns";

/** Query parameter by which a caller asks a computer controller to include
 * `unconfirmedInput` in an action receipt, on the same terms as
 * {@link COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER}. */
export const COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER = "receiptUnconfirmedInput";

/** Query parameter by which a caller asks a computer controller to include
 * `valueCommit` in an action receipt, on the same terms as
 * {@link COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER}. */
export const COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER = "receiptValueCommit";

export const ComputerActionReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId,
      state: InteractionOperationState,
      dispatchedAt: primitives.string.datetime({ offset: true }).nullable(),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
      observation: ComputerObservation.nullable(),
      error: InteractionError.nullable(),
      /** Actions that acted on an element of another role than the one named,
       * in dispatch order. Present only when the controller supports it and the
       * caller asked for it; never persisted in the controller's operation
       * journal, so an idempotent replay omits it. */
      roleStandIns: z
        .array(ComputerActionRoleStandIn)
        .max(INTERACTION_MAX_ACTIONS_PER_BATCH)
        .optional(),
      /** The action sent raw input (a click or a key press) that its driver
       * reported as delivered without any confirmation that the app acted on
       * it. Present only when the controller supports it and the caller asked
       * for it; never persisted in the controller's operation journal. */
      unconfirmedInput: z.literal(true).optional(),
      /** The action wrote a value or typed text that its driver could not
       * confirm the app took: "not_committed" when the edit could not be
       * ended or the app replaced the value when it ended, "unproven" when
       * nothing but the field reading the value back shows the app took it.
       * The weaker of its writes'; absent when every write was confirmed or
       * the driver said nothing. Present only when the controller supports it
       * and the caller asked for it; never persisted in the controller's
       * operation journal. */
      valueCommit: z.enum(["not_committed", "unproven"]).optional(),
    })
    .strict()
    .superRefine((receipt, context) => {
      if (receipt.state === "completed" && (receipt.error !== null || receipt.settledAt === null)) {
        context.addIssue({
          code: "custom",
          message: "completed receipt must settle without error",
        });
      }
      if (
        (receipt.state === "failed" || receipt.state === "outcome_unknown") &&
        (receipt.error === null || receipt.settledAt === null)
      ) {
        context.addIssue({
          code: "custom",
          message: "terminal error receipt requires error and time",
        });
      }
      if (receipt.state === "dispatched" && receipt.dispatchedAt === null) {
        context.addIssue({
          code: "custom",
          message: "dispatched receipt requires dispatch time",
        });
      }
    }),
);
export type ComputerActionReceipt = z.infer<typeof ComputerActionReceipt>;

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

/** Human/API action request. Authenticated durable authority supplies the
 * resource, controller and actor fences before controller dispatch. */
export const ComputerActionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      targetId: boundedOpaqueId,
      expectedTargetGeneration: opaqueGeneration,
      expectedObservationId: boundedOpaqueId.nullable(),
      expectedFrameId: opaqueGeneration.nullable(),
      action: ComputerActionRequestAction,
    })
    .strict()
    .superRefine((request, context) => {
      if (
        (request.action.type === "batch" ? request.action.actions : [request.action]).some(
          (action) => action.type === "semantic" && action.locator.kind === "ref",
        ) &&
        request.expectedObservationId === null
      ) {
        context.addIssue({
          code: "custom",
          path: ["expectedObservationId"],
          message: "semantic ref actions require expectedObservationId",
        });
      }
      if (request.action.type === "pointer") {
        if (request.expectedFrameId !== request.action.frameId) {
          context.addIssue({
            code: "custom",
            path: ["expectedFrameId"],
            message: "pointer action frameId must match expectedFrameId",
          });
        }
      } else if (request.expectedFrameId !== null) {
        context.addIssue({
          code: "custom",
          path: ["expectedFrameId"],
          message: "expectedFrameId is only valid for pointer actions",
        });
      }
    }),
);
export type ComputerActionRequest = z.infer<typeof ComputerActionRequest>;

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

/** Native desktop calls share ComputerSession authority and its operation journal.
 * CUA owns argument schemas; session/lifecycle authority never comes from callers. */
export const ComputerNativeCallRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      tool: primitives.string.regex(/^[a-z_]+$/).max(80),
      arguments: z.record(primitives.string, z.unknown()),
    })
    .strict(),
);
export type ComputerNativeCallRequest = z.infer<typeof ComputerNativeCallRequest>;
export const ComputerNativeCommand = /* @__PURE__ */ defineSchema(() =>
  ComputerNativeCallRequest.extend({
    protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
    computerSessionId: primitives.uuid,
    controllerGeneration: opaqueGeneration,
    targetId: z.null(),
    actor: InteractionActor,
    /** Controller-private; see BrowserActionCommand.secretValues. */
    secretValues: InteractionSecretValues.optional(),
  }).strict(),
);
export type ComputerNativeCommand = z.infer<typeof ComputerNativeCommand>;
export const ComputerNativeResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      target: z.null(),
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      tool: primitives.string,
      // Original MCP content, including partial/refusal evidence and images.
      result: z
        .object({
          content: z.array(z.record(primitives.string, z.unknown())),
          structuredContent: z.unknown().optional(),
          isError: primitives.optionalBoolean,
        })
        .passthrough(),
      outcome: z.enum(["completed", "failed", "outcome_unknown"]),
      error: InteractionError.nullable(),
    })
    .strict(),
);
export type ComputerNativeResult = z.infer<typeof ComputerNativeResult>;
export const ComputerNativeReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: z.null(),
      state: InteractionOperationState,
      dispatchedAt: primitives.string.datetime({ offset: true }).nullable(),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
      observation: ComputerNativeResult.nullable(),
      error: InteractionError.nullable(),
    })
    .strict(),
);
export type ComputerNativeReceipt = z.infer<typeof ComputerNativeReceipt>;
export const ComputerOperationCommand = /* @__PURE__ */ defineSchema(() =>
  z.union([ComputerNativeCommand, ComputerActionCommand]),
);
export type ComputerOperationCommand = z.infer<typeof ComputerOperationCommand>;
export const ComputerOperationReceipt = /* @__PURE__ */ defineSchema(() =>
  z.union([ComputerNativeReceipt, ComputerActionReceipt]),
);
export type ComputerOperationReceipt = z.infer<typeof ComputerOperationReceipt>;
export const ComputerOperationObservation = /* @__PURE__ */ defineSchema(() =>
  z.union([ComputerNativeResult, ComputerObservation]),
);
export type ComputerOperationObservation = z.infer<typeof ComputerOperationObservation>;

// ---------------------------------------------------------------------------
// Secret references in interaction commands (design §10B.4, BR-1..3).
//
// The API resolves `{{secret:…}}` references for agent callers and sends the
// plaintext beside the command in `secretValues`. The controller materializes
// the action with these helpers immediately before driver dispatch, so the
// digest, journal, receipts and observations only ever see references.
// ---------------------------------------------------------------------------

export class InteractionSecretValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InteractionSecretValueError";
  }
}

/** Replace each reference with its value from `values` and remove escapes.
 * Throws when a reference has no value or a candidate is malformed; the
 * message never contains a value. */
export function substituteSecretText(text: string, values: InteractionSecretValues): string {
  if (!containsSecretReference(text)) return text;
  return tokenizeSecretText(text)
    .map((token) => {
      if (token.type === "text") return token.value;
      if (token.type === "invalid") {
        throw new InteractionSecretValueError(`invalid secret reference: ${token.reason}`);
      }
      const value = values[referenceKey(token.reference)];
      if (value === undefined) {
        throw new InteractionSecretValueError(
          `no value was supplied for secret reference ${token.reference.raw}`,
        );
      }
      return value;
    })
    .join("");
}

/** The text fields of a browser action that may carry secret references. */
export function browserActionSecretTexts(action: BrowserAction | BrowserActionBatch): string[] {
  if (action.type === "batch") return action.actions.flatMap(browserActionSecretTexts);
  switch (action.type) {
    case "fill":
      return [action.value];
    case "type":
      return [action.text];
    case "clipboard":
      return action.operation === "write" && action.text !== undefined ? [action.text] : [];
    default:
      return [];
  }
}

function materializeBrowserAction(
  action: BrowserAction,
  values: InteractionSecretValues,
): BrowserAction {
  switch (action.type) {
    case "fill":
      return { ...action, value: substituteSecretText(action.value, values) };
    case "type":
      return { ...action, text: substituteSecretText(action.text, values) };
    case "clipboard":
      return action.operation === "write" && action.text !== undefined
        ? { ...action, text: substituteSecretText(action.text, values) }
        : action;
    default:
      return action;
  }
}

/** The action to dispatch: references replaced when the command carries
 * `secretValues`; otherwise the action exactly as written (literal text). */
export function materializeBrowserActionSecrets(
  command: Pick<BrowserActionCommand, "action" | "secretValues">,
): BrowserAction | BrowserActionBatch {
  const values = command.secretValues;
  if (values === undefined) return command.action;
  const action = command.action;
  if (action.type === "batch") {
    return {
      ...action,
      actions: action.actions.map((entry) => materializeBrowserAction(entry, values)),
    };
  }
  return materializeBrowserAction(action, values);
}

/** The text fields of a computer action that may carry secret references. */
export function computerActionSecretTexts(action: ComputerAction | ComputerActionBatch): string[] {
  switch (action.type) {
    case "batch":
      return action.actions.flatMap((entry) => computerActionSecretTexts(entry));
    case "keyboard":
      return action.action === "type" ? [action.value] : [];
    case "semantic":
      return action.action === "set_value" && typeof action.value === "string"
        ? [action.value]
        : [];
    case "clipboard":
      return action.operation === "write" && action.text !== undefined ? [action.text] : [];
    default:
      return [];
  }
}

export function materializeComputerActionSecrets(
  command: Pick<ComputerActionCommand, "action" | "secretValues">,
): ComputerAction | ComputerActionBatch {
  const values = command.secretValues;
  const action = command.action;
  if (values === undefined) return action;
  switch (action.type) {
    case "batch":
      return {
        ...action,
        actions: action.actions.map(
          (entry) =>
            materializeComputerActionSecrets({
              action: entry,
              secretValues: values,
            }) as (typeof action.actions)[number],
        ),
      };
    case "keyboard":
      return action.action === "type"
        ? { ...action, value: substituteSecretText(action.value, values) }
        : action;
    case "semantic":
      return action.action === "set_value" && typeof action.value === "string"
        ? { ...action, value: substituteSecretText(action.value, values) }
        : action;
    case "clipboard":
      return action.operation === "write" && action.text !== undefined
        ? { ...action, text: substituteSecretText(action.text, values) }
        : action;
    default:
      return action;
  }
}

/** Native desktop call arguments with every reference in every string replaced. */
export function materializeComputerNativeSecrets(
  command: Pick<ComputerNativeCommand, "arguments" | "secretValues">,
): Record<string, unknown> {
  const values = command.secretValues;
  if (values === undefined) return command.arguments;
  return replaceReferencesDeep(command.arguments, (reference) => {
    const value = values[referenceKey(reference)];
    if (value === undefined) {
      throw new InteractionSecretValueError(
        `no value was supplied for secret reference ${reference.raw}`,
      );
    }
    return value;
  });
}

/** The command without its private side map: what digests and journals bind. */
export function withoutInteractionSecretValues<T extends { secretValues?: unknown }>(
  command: T,
): Omit<T, "secretValues"> {
  if (!("secretValues" in command)) return command;
  const { secretValues: _omitted, ...rest } = command;
  return rest;
}

// ---------------------------------------------------------------------------
// Agent-owned passkeys (design §10B.4, BR-5). browserd hosts a CDP WebAuthn
// virtual authenticator on every page target. The API loads the principal's
// passkey items into it and pulls registration and assertion events back with
// one control call around every agent browser action.
// ---------------------------------------------------------------------------

const passkeyBinary = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(16_384)
    .regex(/^[A-Za-z0-9+/_-]+={0,2}$/u, "expected base64 or base64url"),
);

/** A WebAuthn credential as the virtual authenticator holds it. Binary fields
 * use the CDP encoding (base64). `privateKey` is PKCS#8. */
export const BrowserPasskeyCredentialMaterial = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      rpId: z.string().min(1).max(253),
      credentialId: passkeyBinary,
      userHandle: passkeyBinary.nullable(),
      userName: z.string().max(512).nullable(),
      userDisplayName: z.string().max(512).nullable(),
      privateKey: passkeyBinary,
      signCount: z.number().int().nonnegative().max(0xffff_ffff),
      backupEligibility: z.boolean().optional(),
      backupState: z.boolean().optional(),
    })
    .strict(),
);
export type BrowserPasskeyCredentialMaterial = z.infer<typeof BrowserPasskeyCredentialMaterial>;

/** A vault passkey item loaded into the session's authenticators. */
export const BrowserPasskeyCredential = /* @__PURE__ */ defineSchema(() =>
  BrowserPasskeyCredentialMaterial.extend({
    itemId: primitives.uuid,
  }).strict(),
);
export type BrowserPasskeyCredential = z.infer<typeof BrowserPasskeyCredential>;

export const BrowserPasskeyEvent = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("type", [
    z
      .object({
        type: z.literal("registered"),
        eventId: primitives.uuid,
        occurredAt: primitives.string.datetime({ offset: true }),
        targetId: boundedOpaqueId,
        /** Top-level origin of the page that registered it, when known. */
        origin: z.string().max(2_048).nullable(),
        credential: BrowserPasskeyCredentialMaterial,
        /** The owner of the credential set loaded when the page registered it
         *  (null when none was named). Returned only to a caller that names
         *  its own owner. */
        owner: primitives.nullableUuid.optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("asserted"),
        eventId: primitives.uuid,
        occurredAt: primitives.string.datetime({ offset: true }),
        targetId: boundedOpaqueId,
        rpId: z.string().min(1).max(253),
        credentialId: passkeyBinary,
        /** Vault item the credential was loaded from; null for one registered in this session and not yet synced. */
        itemId: primitives.nullableUuid,
        signCount: z.number().int().nonnegative().max(0xffff_ffff),
      })
      .strict(),
  ]),
);
export type BrowserPasskeyEvent = z.infer<typeof BrowserPasskeyEvent>;

export const BROWSER_MAX_PASSKEY_CREDENTIALS = 256;
export const BROWSER_MAX_PASSKEY_EVENTS = 256;

/** Controller-private. `credentials` replaces the loaded set (null keeps it).
 * Events stay pending in browserd until a later sync acknowledges them.
 * `owner` names the agent attempt the caller syncs for. It travels as the
 * `owner` query parameter, which controllers that predate it ignore; a
 * controller that knows it records the owner of each replacement set, stamps
 * registrations with it, and never carries one owner's unacknowledged
 * registrations into another owner's set. */
export const BrowserPasskeySyncRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      credentials: z
        .array(BrowserPasskeyCredential)
        .max(BROWSER_MAX_PASSKEY_CREDENTIALS)
        .nullable(),
      acknowledgeEventIds: z.array(primitives.uuid).max(BROWSER_MAX_PASSKEY_EVENTS),
      owner: primitives.nullableUuid.optional(),
    })
    .strict(),
);
export type BrowserPasskeySyncRequest = z.infer<typeof BrowserPasskeySyncRequest>;

export const BrowserPasskeySyncResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      /** Page targets that currently host a virtual authenticator. */
      authenticators: primitives.nonnegativeInteger,
      events: z.array(BrowserPasskeyEvent).max(BROWSER_MAX_PASSKEY_EVENTS),
      /** Sent only when the caller opts into backup-flag negotiation. */
      supportsBackupFlags: z.literal(true).optional(),
      /** Sent only when the caller names an owner: registrations carry theirs. */
      supportsOwners: z.literal(true).optional(),
    })
    .strict(),
);
export type BrowserPasskeySyncResponse = z.infer<typeof BrowserPasskeySyncResponse>;
