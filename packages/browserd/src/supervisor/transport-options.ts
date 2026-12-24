import { NetworkRouteConsistency } from "@opengeni/contracts";
import { InteractionControllerError } from "@opengeni/interaction";
import { resolve } from "node:path";
import type { BrowserSupervisorNetworkRoute, BrowserSupervisorTransport } from "./types";
import { boundedOpaqueText, boundedText, validateLocale, validateTimezone } from "./values";
import { isUuid } from "@opengeni/contracts/values";

export function validateBrowserTransport(
  input: BrowserSupervisorTransport,
): BrowserSupervisorTransport {
  if (input.kind === "managed") {
    if (
      input.engine !== undefined &&
      input.engine !== "chromium" &&
      input.engine !== "lightpanda"
    ) {
      throw new Error("managed browser engine is unsupported");
    }
    if (
      input.ephemeralPartition !== undefined &&
      (!/^[0-9a-f]{64}$/u.test(input.ephemeralPartition) ||
        (input.engine !== undefined && input.engine !== "chromium"))
    ) {
      throw new Error("ephemeral browser partition is invalid");
    }
    return {
      kind: "managed",
      engine: input.engine ?? "chromium",
      ...(input.ephemeralPartition ? { ephemeralPartition: input.ephemeralPartition } : {}),
    };
  }
  if (input.kind === "external_provider") {
    if (input.providerId !== "browserbase" && input.providerId !== "kernel") {
      throw new Error("external browser provider is unsupported");
    }
    const timeoutSeconds = input.timeoutSeconds;
    if (
      timeoutSeconds !== undefined &&
      (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86_400)
    ) {
      throw new Error("external browser timeout is invalid");
    }
    return {
      kind: "external_provider",
      providerId: input.providerId,
      placementId: boundedText(input.placementId, 1, 512, "external browser placement id"),
      authority: {
        apiKey: providerCredential(input.authority.apiKey),
        ...(input.authority.endpoint
          ? { endpoint: providerEndpoint(input.authority.endpoint) }
          : {}),
      },
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
      ...(input.stealth === undefined ? {} : { stealth: input.stealth }),
    };
  }
  if (input.kind !== "attached_chrome") throw new Error("browser transport is unsupported");
  if (!isUuid(input.deviceId)) throw new Error("attached browser id must be a UUID");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(input.connectionGeneration)) {
    throw new Error("attached browser connection generation is invalid");
  }
  const browserName = boundedText(input.browserName, 1, 100, "attached browser name");
  const browserVersion = boundedText(input.browserVersion, 1, 256, "attached browser version");
  return {
    kind: "attached_chrome",
    deviceId: input.deviceId,
    connectionGeneration: input.connectionGeneration,
    browserName,
    browserVersion,
    ...(input.authorityFile ? { authorityFile: resolve(input.authorityFile) } : {}),
  };
}

function providerCredential(value: string): string {
  if (
    Buffer.byteLength(value) < 1 ||
    Buffer.byteLength(value) > 8_192 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error("external browser provider credential is invalid");
  }
  return value;
}

function providerEndpoint(value: string): string {
  if (Buffer.byteLength(value) > 16_384) {
    throw new Error("external browser provider endpoint is invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("external browser provider endpoint is invalid");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error("external browser provider endpoint is invalid");
  }
  return parsed.toString().replace(/\/$/u, "");
}

export function validateBrowserNetworkRoute(
  input: BrowserSupervisorNetworkRoute,
  transport: BrowserSupervisorTransport,
): BrowserSupervisorNetworkRoute {
  if (!isUuid(input.routeId)) throw new Error("network route id must be a UUID");
  if (!Number.isSafeInteger(input.routeVersion) || input.routeVersion < 1) {
    throw new Error("network route version is invalid");
  }
  if (!/^[A-Za-z0-9._~-]{16,256}$/u.test(input.authorityDigest)) {
    throw new Error("network route authority digest is invalid");
  }
  if (
    input.kind !== "direct" &&
    input.kind !== "proxy" &&
    input.kind !== "managed" &&
    input.kind !== "tunnel"
  ) {
    throw new Error("network route kind is unsupported");
  }
  const consistency = NetworkRouteConsistency.parse(input.consistency);
  if (consistency.locale) validateLocale(consistency.locale);
  if (consistency.timezone) validateTimezone(consistency.timezone);
  const expectedDns =
    input.kind === "proxy" ? "proxy" : input.kind === "managed" ? "provider" : "placement";
  if (consistency.dns !== expectedDns) {
    throw new InteractionControllerError(
      "unsupported",
      `network route ${input.kind} cannot provide ${consistency.dns} DNS`,
    );
  }
  if (consistency.webRtc === "proxy_only" && input.kind !== "proxy" && input.kind !== "managed") {
    throw new InteractionControllerError(
      "unsupported",
      "WebRTC proxy-only routing requires a proxy network route",
    );
  }
  if (transport.kind === "attached_chrome" && input.kind === "proxy") {
    throw new InteractionControllerError(
      "unsupported",
      "attached Chrome cannot change its process-scoped proxy route",
    );
  }
  if (
    transport.kind === "attached_chrome" &&
    (consistency.locale !== null ||
      consistency.timezone !== null ||
      consistency.geolocation !== null ||
      consistency.webRtc !== "default")
  ) {
    throw new InteractionControllerError(
      "unsupported",
      "attached Chrome cannot change process-scoped route emulation",
    );
  }
  if (input.kind !== "proxy" && input.proxyUrl !== undefined) {
    throw new Error("non-proxy network route contains proxy authority");
  }
  const providerRoute =
    input.providerRoute === undefined ? undefined : validateProviderRoute(input.providerRoute);
  if (input.kind !== "managed" && providerRoute !== undefined) {
    throw new Error("non-managed network route contains provider material");
  }
  if (input.kind === "managed" && providerRoute === undefined) {
    throw new Error("managed network route omits provider material");
  }
  if (input.kind === "managed") {
    if (transport.kind !== "external_provider") {
      throw new InteractionControllerError(
        "unsupported",
        "managed network routes require an external browser provider",
      );
    }
    if (providerRoute?.providerId !== transport.providerId) {
      throw new InteractionControllerError(
        "unsupported",
        "managed network route belongs to another browser provider",
      );
    }
  }
  const proxyUrl = input.proxyUrl === undefined ? undefined : validateProxyUrl(input.proxyUrl);
  return {
    routeId: input.routeId,
    routeVersion: input.routeVersion,
    authorityDigest: input.authorityDigest,
    kind: input.kind,
    consistency,
    ...(proxyUrl === undefined ? {} : { proxyUrl }),
    ...(providerRoute === undefined ? {} : { providerRoute }),
  };
}

function validateProviderRoute(
  input: NonNullable<BrowserSupervisorNetworkRoute["providerRoute"]>,
): NonNullable<BrowserSupervisorNetworkRoute["providerRoute"]> {
  if (input.providerId !== "browserbase" && input.providerId !== "kernel") {
    throw new Error("managed network route provider is unsupported");
  }
  if (
    input.egressClass !== "datacenter" &&
    input.egressClass !== "residential" &&
    input.egressClass !== "isp"
  ) {
    throw new Error("managed network route egress class is invalid");
  }
  return {
    providerId: input.providerId,
    routeId: boundedOpaqueText(input.routeId, 1, 512, "managed network route provider id"),
    egressClass: input.egressClass,
    region:
      input.region === null
        ? null
        : boundedOpaqueText(input.region, 1, 128, "managed network route region"),
  };
}

function validateProxyUrl(value: string): string {
  if (Buffer.byteLength(value) > 16_384) throw new Error("proxy authority exceeds its envelope");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("proxy authority URL is invalid");
  }
  if (
    !["http:", "https:", "socks5:"].includes(url.protocol) ||
    !url.hostname ||
    (!url.port && url.protocol !== "http:" && url.protocol !== "https:") ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search ||
    url.hash
  ) {
    throw new Error("proxy authority URL is invalid");
  }
  return url.toString();
}
