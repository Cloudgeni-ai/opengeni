import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  attachedBridgeGeneration,
  boundedOpaqueId,
  boundedUrl,
  opaqueGeneration,
} from "./primitives";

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
