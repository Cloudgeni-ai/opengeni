import {
  BrowserActionCommand,
  type BrowserActionCommand as BrowserActionCommandValue,
  BrowserExternalAuthCommand,
  type BrowserExternalAuthCommand as BrowserExternalAuthCommandValue,
  ComputerActionCommand,
  type ComputerActionCommand as ComputerActionCommandValue,
  ComputerCursorIdentity,
  NetworkRouteConsistency,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { BROWSER_CONTROL_MAX_JSON_BYTES } from "../protocol";
import type {
  BrowserStateRestoreInput,
  BrowserSupervisorSessionOptions,
} from "../supervisor/types";
import { requireToken } from "./access";
import { MAX_TOKEN_GENERATION } from "./limits";
import {
  assertOnlyKeys,
  requireBoolean,
  requireGeneration,
  requireInteger,
  requireOpaqueId,
  requireString,
  requireUuid,
} from "./parameters";
import { ProtocolError } from "./responses";
import { parseStateRestore } from "./state-parsing";
import { parseBrowserTransport } from "./transport-parsing";

export function routeNeedsControl(segments: readonly string[], request: Request): boolean {
  // Passkey sync carries private keys both ways.
  if (segments[3] === "passkeys") return true;
  if (
    segments[3] === "actions" ||
    segments[3] === "external-auth" ||
    (segments[3] === "downloads" && (segments[5] === "exports" || segments[5] === "uploads")) ||
    (segments[3] === "recordings" && request.method === "POST") ||
    (segments[3] === "operations" && request.method === "POST")
  ) {
    return true;
  }
  if (segments[3] !== "targets") return false;
  if (segments.length === 4) return request.method === "POST";
  if (segments.length === 5)
    return (
      request.method === "DELETE" ||
      (segments[4] === "open-with-inventory" && request.method === "POST")
    );
  return segments[5] === "select";
}

export function routeNeedsComputerControl(segments: readonly string[]): boolean {
  return segments[3] === "actions" || segments[3] === "native-calls" || segments[3] === "heartbeat";
}

export async function readJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new ProtocolError("invalid_action", "application/json body is required", 415);
  }
  const declared = request.headers.get("content-length");
  if (declared) {
    if (!/^(0|[1-9][0-9]*)$/u.test(declared) || !Number.isSafeInteger(Number(declared))) {
      throw new ProtocolError("invalid_action", "content-length is invalid", 400);
    }
    if (Number(declared) > BROWSER_CONTROL_MAX_JSON_BYTES) {
      throw new ProtocolError("invalid_action", "request body is too large", 413);
    }
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new ProtocolError("invalid_action", "request body is empty or too large", 413);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ProtocolError("invalid_action", "request body is invalid JSON", 400);
  }
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const value = await readJson(request);
  if (!isRecord(value)) throw new ProtocolError("invalid_action", "JSON object is required", 400);
  return value;
}

export function parseActionCommand(value: unknown): BrowserActionCommandValue {
  const result = BrowserActionCommand.safeParse(value);
  if (!result.success) throw new ProtocolError("invalid_action", "browser action is invalid", 400);
  return result.data;
}

export function parseExternalAuthCommand(value: unknown): BrowserExternalAuthCommandValue {
  const result = BrowserExternalAuthCommand.safeParse(value);
  if (!result.success) {
    throw new ProtocolError("invalid_action", "external-auth command is invalid", 400);
  }
  return result.data;
}

export function parseComputerActionCommand(value: unknown): ComputerActionCommandValue {
  const result = ComputerActionCommand.safeParse(value);
  if (!result.success) throw new ProtocolError("invalid_action", "computer action is invalid", 400);
  return result.data;
}

export function parseCreateSession(value: Record<string, unknown>): {
  browserSessionId: string;
  controllerGeneration: string;
  tokenGeneration: number;
  controlToken: string;
  viewToken: string;
  headed: boolean;
  initialUrl?: string;
  recoverExistingWorkingDirectory?: true;
  transport?: NonNullable<BrowserSupervisorSessionOptions["transport"]>;
  networkRoute?: NonNullable<BrowserSupervisorSessionOptions["networkRoute"]>;
  linkedComputer?: { computerSessionId: string; controllerGeneration: string };
  restore?: BrowserStateRestoreInput & { dataKey: Buffer; aad: Buffer };
} {
  assertOnlyKeys(value, [
    "browserSessionId",
    "controllerGeneration",
    "tokenGeneration",
    "controlToken",
    "viewToken",
    "headed",
    "initialUrl",
    "transport",
    "networkRoute",
    "linkedComputer",
    "restore",
    "recoverExistingWorkingDirectory",
  ]);
  if (
    value.recoverExistingWorkingDirectory !== undefined &&
    (value.recoverExistingWorkingDirectory !== true ||
      value.restore !== undefined ||
      value.initialUrl !== undefined)
  ) {
    throw new ProtocolError(
      "invalid_action",
      "working directory recovery cannot restore or navigate",
      400,
    );
  }
  return {
    browserSessionId: requireUuid(value.browserSessionId, "browserSessionId"),
    controllerGeneration: requireGeneration(value.controllerGeneration),
    tokenGeneration: requireInteger(
      value.tokenGeneration,
      "tokenGeneration",
      1,
      MAX_TOKEN_GENERATION,
    ),
    controlToken: requireToken(value.controlToken, "controlToken"),
    viewToken: requireToken(value.viewToken, "viewToken"),
    headed: requireBoolean(value.headed, "headed"),
    ...(value.recoverExistingWorkingDirectory
      ? { recoverExistingWorkingDirectory: true as const }
      : {}),
    ...(value.initialUrl === undefined
      ? {}
      : { initialUrl: requireString(value.initialUrl, "initialUrl", 16_384) }),
    ...(value.transport === undefined ? {} : { transport: parseBrowserTransport(value.transport) }),
    ...(value.networkRoute === undefined
      ? {}
      : { networkRoute: parseBrowserNetworkRoute(value.networkRoute) }),
    ...(value.linkedComputer === undefined
      ? {}
      : { linkedComputer: parseLinkedComputer(value.linkedComputer) }),
    ...(value.restore === undefined ? {} : { restore: parseStateRestore(value.restore) }),
  };
}

function parseBrowserNetworkRoute(
  value: unknown,
): NonNullable<BrowserSupervisorSessionOptions["networkRoute"]> {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "browser network route is invalid", 400);
  }
  assertOnlyKeys(value, [
    "routeId",
    "routeVersion",
    "authorityDigest",
    "kind",
    "consistency",
    "proxyUrl",
    "providerRoute",
  ]);
  if (
    value.kind !== "direct" &&
    value.kind !== "proxy" &&
    value.kind !== "managed" &&
    value.kind !== "tunnel"
  ) {
    throw new ProtocolError("invalid_action", "browser network route kind is unsupported", 400);
  }
  const consistency = NetworkRouteConsistency.safeParse(value.consistency);
  if (!consistency.success) {
    throw new ProtocolError("invalid_action", "browser network route consistency is invalid", 400);
  }
  const authorityDigest = requireString(
    value.authorityDigest,
    "browser network route authority digest",
    256,
  );
  if (!/^[A-Za-z0-9._~-]{16,256}$/u.test(authorityDigest)) {
    throw new ProtocolError("invalid_action", "browser network route authority is invalid", 400);
  }
  return {
    routeId: requireUuid(value.routeId, "browser network route id"),
    routeVersion: requireInteger(
      value.routeVersion,
      "browser network route version",
      1,
      MAX_TOKEN_GENERATION,
    ),
    authorityDigest,
    kind: value.kind,
    consistency: consistency.data,
    ...(value.proxyUrl === undefined
      ? {}
      : {
          proxyUrl: requireString(value.proxyUrl, "browser proxy authority", 16_384),
        }),
    ...(value.providerRoute === undefined
      ? {}
      : { providerRoute: parseManagedProviderRoute(value.providerRoute) }),
  };
}

function parseManagedProviderRoute(
  value: unknown,
): NonNullable<NonNullable<BrowserSupervisorSessionOptions["networkRoute"]>["providerRoute"]> {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "managed browser route is invalid", 400);
  }
  assertOnlyKeys(value, ["providerId", "routeId", "egressClass", "region"]);
  if (value.providerId !== "browserbase" && value.providerId !== "kernel") {
    throw new ProtocolError("invalid_action", "managed browser route provider is unsupported", 400);
  }
  if (
    value.egressClass !== "datacenter" &&
    value.egressClass !== "residential" &&
    value.egressClass !== "isp"
  ) {
    throw new ProtocolError("invalid_action", "managed browser route egress is invalid", 400);
  }
  if (value.region !== null && typeof value.region !== "string") {
    throw new ProtocolError("invalid_action", "managed browser route region is invalid", 400);
  }
  return {
    providerId: value.providerId,
    routeId: requireOpaqueId(value.routeId, "managed browser provider route id"),
    egressClass: value.egressClass,
    region:
      value.region === null ? null : requireOpaqueId(value.region, "managed browser route region"),
  };
}

function parseLinkedComputer(value: unknown): {
  computerSessionId: string;
  controllerGeneration: string;
} {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "linkedComputer is invalid", 400);
  }
  assertOnlyKeys(value, ["computerSessionId", "controllerGeneration"]);
  return {
    computerSessionId: requireUuid(value.computerSessionId, "linkedComputer.computerSessionId"),
    controllerGeneration: requireGeneration(value.controllerGeneration),
  };
}

export function parseCreateComputerSession(value: Record<string, unknown>): {
  cursorIdentity?: import("@opengeni/contracts").ComputerCursorIdentity;
  computerSessionId: string;
  controllerGeneration: string;
  tokenGeneration: number;
  controlToken: string;
  viewToken: string;
} {
  assertOnlyKeys(value, [
    "computerSessionId",
    "controllerGeneration",
    "tokenGeneration",
    "controlToken",
    "viewToken",
    "cursorIdentity",
  ]);
  return {
    computerSessionId: requireUuid(value.computerSessionId, "computerSessionId"),
    ...(value.cursorIdentity === undefined
      ? {}
      : { cursorIdentity: parseCursorIdentity(value.cursorIdentity) }),
    controllerGeneration: requireGeneration(value.controllerGeneration),
    tokenGeneration: requireInteger(
      value.tokenGeneration,
      "tokenGeneration",
      1,
      MAX_TOKEN_GENERATION,
    ),
    controlToken: requireToken(value.controlToken, "controlToken"),
    viewToken: requireToken(value.viewToken, "viewToken"),
  };
}

function parseCursorIdentity(value: unknown): import("@opengeni/contracts").ComputerCursorIdentity {
  const parsed = ComputerCursorIdentity.safeParse(value);
  if (!parsed.success) throw new ProtocolError("invalid_action", "cursor identity is invalid", 400);
  return parsed.data;
}
