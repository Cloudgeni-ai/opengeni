import type { ConnectionCredentialPlacement } from "@opengeni/contracts";
import { Buffer } from "node:buffer";
import { stringRecord } from "./oauth-refresh";

const MAX_CREDENTIAL_PLACEMENTS = 32;

const MAX_CREDENTIAL_NAME_BYTES = 256;

const MAX_CREDENTIAL_VALUE_BYTES = 16_384;

const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

const QUERY_NAME_PATTERN = /^[A-Za-z0-9._~-]+$/;

const COOKIE_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const FORBIDDEN_CREDENTIAL_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function normalizedCredentialHeaders(
  headers: Record<string, string>,
  allowEmpty = false,
): Record<string, string> {
  const entries = Object.entries(headers);
  if ((!allowEmpty && entries.length === 0) || entries.length > 32) {
    throw new Error("connection credential returned an invalid header count");
  }
  const normalized: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (
      name.length > 256 ||
      !HEADER_NAME_PATTERN.test(name) ||
      value.length === 0 ||
      value.length > 16_384 ||
      /[\r\n\0]/.test(value) ||
      FORBIDDEN_CREDENTIAL_HEADERS.has(name.toLowerCase()) ||
      name.toLowerCase().startsWith("sec-")
    ) {
      throw new Error("connection credential returned an invalid header");
    }
    if (Object.keys(normalized).some((existing) => existing.toLowerCase() === name.toLowerCase())) {
      throw new Error("connection credential returned duplicate headers");
    }
    normalized[name] = value;
  }
  return normalized;
}

export const BROKERED_CREDENTIAL_SHAPE_HINT =
  'store { headers: { "<Header-Name>": "<value>" } } or { placements: [{ carrier: "header" | "query" | "cookie", name, value, prefix? }] }';

/**
 * Why a non-OAuth credential bundle cannot be placed on a brokered request,
 * or null when the runtime broker can use it. Mirrors
 * `credentialMaterialForConnection` exactly so create-time validation and
 * execution never disagree.
 */
export function brokeredCredentialBundleProblem(
  credential: Record<string, unknown>,
): string | null {
  if (credential.placements !== undefined) {
    try {
      normalizedCredentialPlacements(credential.placements);
      return null;
    } catch (error) {
      return `invalid credential placements (${credentialProblemDetail(error)}); ${BROKERED_CREDENTIAL_SHAPE_HINT}`;
    }
  }
  if (credential.headers !== undefined) {
    const headers = stringRecord(credential.headers);
    if (!headers) {
      return `credential.headers must map header names to string values; ${BROKERED_CREDENTIAL_SHAPE_HINT}`;
    }
    try {
      normalizedCredentialHeaders(headers);
      return null;
    } catch (error) {
      return `invalid credential headers (${credentialProblemDetail(error)}); ${BROKERED_CREDENTIAL_SHAPE_HINT}`;
    }
  }
  const unplaced = Object.keys(credential).filter(
    (key) => key !== "headers" && key !== "placements",
  );
  return `an api_key credential must say where the secret goes on each request${
    unplaced.length > 0
      ? ` (fields such as ${unplaced
          .slice(0, 3)
          .map((key) => JSON.stringify(key.slice(0, 64)))
          .join(", ")} are never sent)`
      : ""
  }; ${BROKERED_CREDENTIAL_SHAPE_HINT}`;
}

function credentialProblemDetail(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/^connection credential returned /, "")
    : "invalid value";
}

export function normalizedCredentialPlacements(value: unknown): ConnectionCredentialPlacement[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CREDENTIAL_PLACEMENTS) {
    throw new Error("connection credential returned an invalid placement count");
  }
  const seen = new Set<string>();
  return value.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("connection credential returned an invalid placement");
    }
    const record = raw as Record<string, unknown>;
    if (
      Object.keys(record).some(
        (key) => key !== "carrier" && key !== "name" && key !== "value" && key !== "prefix",
      )
    ) {
      throw new Error("connection credential returned an invalid placement");
    }
    const carrier = record.carrier;
    const name = record.name;
    const credentialValue = record.value;
    const prefix = record.prefix;
    if (
      (carrier !== "header" && carrier !== "query" && carrier !== "cookie") ||
      typeof name !== "string" ||
      name.length === 0 ||
      Buffer.byteLength(name) > MAX_CREDENTIAL_NAME_BYTES ||
      typeof credentialValue !== "string" ||
      credentialValue.length === 0 ||
      (typeof prefix !== "undefined" && typeof prefix !== "string") ||
      /[\r\n\0]/.test(name) ||
      /[\r\n\0]/.test(credentialValue) ||
      (typeof prefix === "string" && /[\r\n\0]/.test(prefix)) ||
      Buffer.byteLength(`${typeof prefix === "string" ? prefix : ""}${credentialValue}`) >
        MAX_CREDENTIAL_VALUE_BYTES
    ) {
      throw new Error("connection credential returned an invalid placement");
    }
    const normalizedName = carrier === "header" ? name.toLowerCase() : name;
    if (
      (carrier === "header" &&
        (!HEADER_NAME_PATTERN.test(name) ||
          FORBIDDEN_CREDENTIAL_HEADERS.has(normalizedName) ||
          normalizedName.startsWith("sec-"))) ||
      (carrier === "query" && !QUERY_NAME_PATTERN.test(name)) ||
      (carrier === "cookie" &&
        (!COOKIE_NAME_PATTERN.test(name) || /;/.test(`${prefix ?? ""}${credentialValue}`)))
    ) {
      throw new Error("connection credential returned an invalid placement");
    }
    const key = `${carrier}\0${normalizedName}`;
    if (seen.has(key)) {
      throw new Error("connection credential returned duplicate placements");
    }
    seen.add(key);
    return {
      carrier,
      name,
      value: credentialValue,
      ...(typeof prefix === "string" && prefix.length > 0 ? { prefix } : {}),
    };
  });
}

export function headerMapForPlacements(
  placements: readonly ConnectionCredentialPlacement[],
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const placement of placements) {
    if (placement.carrier === "header") {
      headers[placement.name] = `${placement.prefix ?? ""}${placement.value}`;
    }
  }
  return headers;
}
