import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { boundedOpaqueId, boundedUrl } from "./primitives";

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
