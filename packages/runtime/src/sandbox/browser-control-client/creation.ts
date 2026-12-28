import {
  BrowserTarget,
  type BrowserTarget as BrowserTargetValue,
  NetworkRouteConsistency,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { SHA256_PATTERN } from "./constants";
import { BrowserControlProtocolError } from "./errors";
import type {
  PlacementBrowserNetworkRoute,
  PlacementBrowserSessionReference,
  PlacementBrowserTransport,
  PlacementComputerSessionReference,
} from "./types";
import {
  positiveSafeInteger,
  requireBoundedText,
  requireBridgeGeneration,
  requireGeneration,
  requireOpaqueId,
  requireUuid,
} from "./value-checks";

export function localControllerUrl(port: number, path: string): string {
  if (!path.startsWith("/") || path.includes("\0") || path.includes("#")) {
    throw new BrowserControlProtocolError("browser controller request path is invalid");
  }
  return `http://127.0.0.1:${port}${path}`;
}

export function parseReference(value: unknown): PlacementBrowserSessionReference {
  if (!isRecord(value)) throw new BrowserControlProtocolError("browser session binding is invalid");
  return {
    browserSessionId: requireUuid(value.browserSessionId, "browser session id"),
    controllerGeneration: requireGeneration(value.controllerGeneration),
  };
}

/** A create's tab inventory is a convenience: an older controller omits it,
 * and an inventory that does not validate, or that belongs to another
 * binding, is dropped rather than failing a browser that did launch. */
export function creationTargets(
  value: unknown,
  reference: PlacementBrowserSessionReference,
): { targets?: BrowserTargetValue[] } {
  if (!Array.isArray(value) || value.length > 10_000) return {};
  const targets: BrowserTargetValue[] = [];
  for (const entry of value) {
    const parsed = BrowserTarget.safeParse(entry);
    if (
      !parsed.success ||
      parsed.data.browserSessionId !== reference.browserSessionId ||
      parsed.data.controllerGeneration !== reference.controllerGeneration
    )
      return {};
    targets.push(parsed.data);
  }
  return { targets };
}

/** A launch notice is advisory text; an older controller omits it and a
 * malformed one is dropped rather than failing a browser that did launch. */
export function creationNotice(value: unknown): { notice?: string } {
  if (typeof value !== "string") return {};
  const notice = value.replace(/\s+/gu, " ").trim();
  return notice.length > 0 && notice.length <= 1_024 ? { notice } : {};
}

/** The launched display is a report, not authority: anything but a known
 * value is dropped, as from an older controller that sends none. */
export function creationDisplay(value: unknown): { display?: "window" | "offscreen" } {
  return value === "window" || value === "offscreen" ? { display: value } : {};
}

export function parseComputerReference(value: unknown): PlacementComputerSessionReference {
  if (!isRecord(value)) {
    throw new BrowserControlProtocolError("computer session binding is invalid");
  }
  return {
    computerSessionId: requireUuid(value.computerSessionId, "computer session id"),
    controllerGeneration: requireGeneration(value.controllerGeneration),
  };
}

export function placementBrowserTransport(
  input: PlacementBrowserTransport,
): PlacementBrowserTransport {
  if (input.kind === "managed") {
    if (
      input.engine !== undefined &&
      input.engine !== "chromium" &&
      input.engine !== "lightpanda"
    ) {
      throw new BrowserControlProtocolError("managed browser engine is invalid");
    }
    if (input.ephemeralPartition !== undefined && !SHA256_PATTERN.test(input.ephemeralPartition))
      throw new Error("ephemeral browser partition is invalid");
    return {
      kind: "managed",
      engine: input.engine ?? "chromium",
      ...(input.ephemeralPartition ? { ephemeralPartition: input.ephemeralPartition } : {}),
    };
  }
  if (input.kind === "external_provider") {
    if (input.providerId !== "browserbase" && input.providerId !== "kernel") {
      throw new BrowserControlProtocolError("external browser provider is unsupported");
    }
    const endpoint = input.authority.endpoint
      ? boundedHttpUrl(input.authority.endpoint, "external browser provider endpoint")
      : undefined;
    return {
      kind: "external_provider",
      providerId: input.providerId,
      placementId: requireOpaqueId(input.placementId, "external browser placement id"),
      authority: {
        apiKey: requireBoundedText(
          input.authority.apiKey,
          1,
          8_192,
          "external browser provider credential",
        ),
        ...(endpoint ? { endpoint } : {}),
      },
      ...(input.timeoutSeconds === undefined
        ? {}
        : {
            timeoutSeconds: boundedExternalBrowserTimeout(input.timeoutSeconds),
          }),
      ...(input.stealth === undefined ? {} : { stealth: input.stealth }),
    };
  }
  return {
    kind: "attached_chrome",
    deviceId: requireUuid(input.deviceId, "attached browser id"),
    connectionGeneration: requireBridgeGeneration(input.connectionGeneration),
    browserName: requireBoundedText(input.browserName, 1, 100, "attached browser name"),
    browserVersion: requireBoundedText(input.browserVersion, 1, 256, "attached browser version"),
  };
}

function boundedExternalBrowserTimeout(value: number): number {
  const timeout = positiveSafeInteger(value, "external browser timeout");
  if (timeout > 86_400) {
    throw new BrowserControlProtocolError("external browser timeout is invalid");
  }
  return timeout;
}

function boundedHttpUrl(value: string, label: string): string {
  if (Buffer.byteLength(value) > 16_384) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return parsed.toString().replace(/\/$/u, "");
}

export function placementBrowserNetworkRoute(
  input: PlacementBrowserNetworkRoute,
): PlacementBrowserNetworkRoute {
  const kind = input.kind;
  if (kind !== "direct" && kind !== "proxy" && kind !== "managed" && kind !== "tunnel") {
    throw new BrowserControlProtocolError("browser network route kind is invalid");
  }
  if (!/^[A-Za-z0-9._~-]{16,256}$/u.test(input.authorityDigest)) {
    throw new BrowserControlProtocolError("browser network route authority is invalid");
  }
  const proxyUrl = input.proxyUrl === undefined ? undefined : boundedProxyUrl(input.proxyUrl);
  if (kind !== "proxy" && proxyUrl !== undefined) {
    throw new BrowserControlProtocolError("non-proxy browser route contains proxy authority");
  }
  const providerRoute =
    input.providerRoute === undefined ? undefined : placementProviderRoute(input.providerRoute);
  if (kind !== "managed" && providerRoute !== undefined) {
    throw new BrowserControlProtocolError(
      "non-managed browser route contains provider route material",
    );
  }
  if (kind === "managed" && providerRoute === undefined) {
    throw new BrowserControlProtocolError("managed browser route omits provider route material");
  }
  return {
    routeId: requireUuid(input.routeId, "network route id"),
    routeVersion: positiveSafeInteger(input.routeVersion, "network route version"),
    authorityDigest: input.authorityDigest,
    kind,
    consistency: NetworkRouteConsistency.parse(input.consistency),
    ...(proxyUrl === undefined ? {} : { proxyUrl }),
    ...(providerRoute === undefined ? {} : { providerRoute }),
  };
}

function placementProviderRoute(
  input: NonNullable<PlacementBrowserNetworkRoute["providerRoute"]>,
): NonNullable<PlacementBrowserNetworkRoute["providerRoute"]> {
  if (input.providerId !== "browserbase" && input.providerId !== "kernel") {
    throw new BrowserControlProtocolError("managed browser route provider is unsupported");
  }
  if (
    input.egressClass !== "datacenter" &&
    input.egressClass !== "residential" &&
    input.egressClass !== "isp"
  ) {
    throw new BrowserControlProtocolError("managed browser route egress class is invalid");
  }
  return {
    providerId: input.providerId,
    routeId: requireOpaqueId(input.routeId, "managed browser provider route id"),
    egressClass: input.egressClass,
    region:
      input.region === null
        ? null
        : requireBoundedText(input.region, 1, 128, "managed browser route region"),
  };
}

function boundedProxyUrl(value: string): string {
  if (Buffer.byteLength(value) > 16_384) {
    throw new BrowserControlProtocolError("browser proxy authority is too large");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BrowserControlProtocolError("browser proxy authority is invalid");
  }
  if (
    !["http:", "https:", "socks5:"].includes(url.protocol) ||
    !url.hostname ||
    (!url.port && url.protocol !== "http:" && url.protocol !== "https:") ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search ||
    url.hash
  ) {
    throw new BrowserControlProtocolError("browser proxy authority is invalid");
  }
  return url.toString();
}
