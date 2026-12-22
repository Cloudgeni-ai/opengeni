import {
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  BrowserRevisionMaterialization,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import type { BrowserStateCaptureInput, BrowserStateRestoreInput } from "../supervisor/types";
import {
  assertOnlyKeys,
  requireCanonicalBase64,
  requireGeneration,
  requireInteger,
  requireSha256,
  requireString,
  requireUuid,
} from "./parameters";
import { ProtocolError } from "./responses";

export function parseStateRestore(
  value: unknown,
): BrowserStateRestoreInput & { dataKey: Buffer; aad: Buffer } {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "browser state restore is invalid", 400);
  }
  assertOnlyKeys(value, [
    "objectKey",
    "format",
    "artifactDigest",
    "contentDigest",
    "manifestDigest",
    "sizeBytes",
    "dataKeyBase64",
    "aadBase64",
    "materialization",
    "download",
  ]);
  if (!isRecord(value.download)) {
    throw new ProtocolError("invalid_action", "browser state restore download is invalid", 400);
  }
  assertOnlyKeys(value.download, ["url", "expiresAt"]);
  const materialization = BrowserRevisionMaterialization.safeParse(value.materialization);
  if (!materialization.success) {
    throw new ProtocolError(
      "invalid_action",
      "browser state restore materialization is invalid",
      400,
    );
  }
  if (value.format !== BROWSER_PROFILE_ARTIFACT_FORMAT) {
    throw new ProtocolError("invalid_action", "browser state restore format is unsupported", 400);
  }
  const dataKey = requireCanonicalBase64(value.dataKeyBase64, 32, 32, "browser state data key");
  let aad: Buffer | null = null;
  try {
    aad = requireCanonicalBase64(value.aadBase64, 1, 16 * 1024, "browser state associated data");
    return {
      objectKey: requireBrowserStateObjectKey(value.objectKey),
      format: BROWSER_PROFILE_ARTIFACT_FORMAT,
      artifactDigest: requireSha256(value.artifactDigest, "artifact digest"),
      contentDigest: requireSha256(value.contentDigest, "content digest"),
      manifestDigest: requireSha256(value.manifestDigest, "manifest digest"),
      sizeBytes: requireInteger(
        value.sizeBytes,
        "browser state artifact size",
        1,
        Number.MAX_SAFE_INTEGER,
      ),
      dataKey,
      aad,
      materialization: materialization.data,
      download: {
        url: requireString(value.download.url, "browser state download URL", 16 * 1024),
        expiresAt: requireString(value.download.expiresAt, "browser state download expiry", 128),
      },
    };
  } catch (error) {
    dataKey.fill(0);
    aad?.fill(0);
    throw error;
  }
}

export function parseStateCapture(
  value: Record<string, unknown>,
  browserSessionId: string,
): BrowserStateCaptureInput & { dataKey: Buffer; aad: Buffer } {
  assertOnlyKeys(value, [
    "operationId",
    "controllerGeneration",
    "objectKey",
    "afterCapture",
    "dataKeyBase64",
    "aadBase64",
    "upload",
  ]);
  if (!isRecord(value.upload)) {
    throw new ProtocolError("invalid_action", "browser state upload is invalid", 400);
  }
  assertOnlyKeys(value.upload, ["url", "requiredHeaders", "expiresAt"]);
  if (!isRecord(value.upload.requiredHeaders)) {
    throw new ProtocolError("invalid_action", "browser state upload headers are invalid", 400);
  }
  const requiredHeaders: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value.upload.requiredHeaders)) {
    requiredHeaders[name] = requireString(headerValue, "browser state upload header", 8_192);
  }
  const dataKey = requireCanonicalBase64(value.dataKeyBase64, 32, 32, "browser state data key");
  let aad: Buffer | null = null;
  try {
    aad = requireCanonicalBase64(value.aadBase64, 1, 16 * 1024, "browser state associated data");
    return {
      browserSessionId,
      operationId: requireUuid(value.operationId, "browser state operation id"),
      controllerGeneration: requireGeneration(value.controllerGeneration),
      objectKey: requireBrowserStateObjectKey(value.objectKey),
      afterCapture: requireStateCaptureDisposition(value.afterCapture),
      dataKey,
      aad,
      upload: {
        url: requireString(value.upload.url, "browser state upload URL", 16 * 1024),
        requiredHeaders,
        expiresAt: requireString(value.upload.expiresAt, "browser state upload expiry", 128),
      },
    };
  } catch (error) {
    dataKey.fill(0);
    aad?.fill(0);
    throw error;
  }
}

function requireStateCaptureDisposition(value: unknown): "restart" | "stop" {
  if (value !== "restart" && value !== "stop") {
    throw new ProtocolError(
      "invalid_action",
      "browser state post-capture behavior is invalid",
      400,
    );
  }
  return value;
}

function requireBrowserStateObjectKey(value: unknown): string {
  const key = requireString(value, "browser state object key", 2_048);
  if (
    !/^workspaces\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/browser-state\/[A-Za-z0-9._=-]+(?:\/[A-Za-z0-9._=-]+)*$/iu.test(
      key,
    )
  ) {
    throw new ProtocolError("invalid_action", "browser state object key is invalid", 400);
  }
  return key;
}
