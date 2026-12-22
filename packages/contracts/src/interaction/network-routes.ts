import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  InteractionCredentialAuthorityRef,
  InteractionPlacement,
  boundedOpaqueId,
  interactionPlacementsEqual,
} from "./primitives";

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
