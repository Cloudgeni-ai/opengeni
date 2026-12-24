import {
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
  BrowserRevisionMaterialization,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { BrowserControlProtocolError } from "./errors";
import type {
  BrowserStateDownloadGrant,
  BrowserStateUploadGrant,
  PlacementBrowserStateCaptureReceipt,
  RestorePlacementBrowserStateInput,
} from "./types";
import {
  boundedUrl,
  nonnegativeSafeInteger,
  positiveSafeInteger,
  requireGeneration,
  requireOpaqueId,
  requireUuid,
  sha256,
  timestamp,
} from "./value-checks";

export function parseStateCaptureReceipt(value: unknown): PlacementBrowserStateCaptureReceipt {
  if (!isRecord(value) || !isRecord(value.manifest)) {
    throw new BrowserControlProtocolError(
      "browser controller returned malformed state-capture data",
    );
  }
  const manifest = value.manifest;
  if (!Array.isArray(manifest.tabs)) {
    throw new BrowserControlProtocolError(
      "browser controller returned malformed state-capture manifest",
    );
  }
  const browserSessionId = requireUuid(value.browserSessionId, "browser session id");
  const controllerGeneration = requireGeneration(value.controllerGeneration);
  const manifestSessionId = requireUuid(
    manifest.browserSessionId,
    "browser state manifest session id",
  );
  const manifestControllerGeneration = requireGeneration(manifest.controllerGeneration);
  if (
    manifestSessionId !== browserSessionId ||
    manifestControllerGeneration !== controllerGeneration
  ) {
    throw new BrowserControlProtocolError(
      "browser controller returned inconsistent state-capture metadata",
    );
  }
  if (
    value.format !== BROWSER_PROFILE_ARTIFACT_FORMAT ||
    manifest.schemaVersion !== 1 ||
    (manifest.engine !== "chromium" && manifest.engine !== "chrome") ||
    (manifest.platform !== "linux" &&
      manifest.platform !== "macos" &&
      manifest.platform !== "windows") ||
    (manifest.architecture !== "x64" && manifest.architecture !== "arm64")
  ) {
    throw new BrowserControlProtocolError(
      "browser controller returned unsupported state-capture metadata",
    );
  }
  if (
    manifest.profileCrypto !== "chromium_basic" &&
    manifest.profileCrypto !== "chromium_mock_keychain" &&
    manifest.profileCrypto !== "platform_bound"
  ) {
    throw new BrowserControlProtocolError(
      "browser controller returned unsupported profile crypto policy",
    );
  }
  const tabs = manifest.tabs.map((tab) => {
    if (!isRecord(tab) || typeof tab.selected !== "boolean") {
      throw new BrowserControlProtocolError(
        "browser controller returned malformed state-capture tab",
      );
    }
    return { url: boundedUrl(tab.url), selected: tab.selected };
  });
  if (tabs.length > 1_000 || tabs.filter((tab) => tab.selected).length > 1) {
    throw new BrowserControlProtocolError("browser controller returned invalid state-capture tabs");
  }
  return {
    operationId: requireUuid(value.operationId, "browser state operation id"),
    browserSessionId,
    controllerGeneration,
    objectKey: browserStateObjectKey(value.objectKey),
    format: BROWSER_PROFILE_ARTIFACT_FORMAT,
    artifactDigest: sha256(value.artifactDigest, "browser state artifact digest"),
    contentDigest: sha256(value.contentDigest, "browser state content digest"),
    sizeBytes: positiveSafeInteger(value.sizeBytes, "browser state artifact size"),
    fileCount: nonnegativeSafeInteger(value.fileCount, "browser state file count"),
    profileBytes: nonnegativeSafeInteger(value.profileBytes, "browser state profile size"),
    manifest: {
      schemaVersion: 1,
      browserSessionId: manifestSessionId,
      controllerGeneration: manifestControllerGeneration,
      capturedAt: timestamp(manifest.capturedAt, "browser state capture time"),
      engine: manifest.engine,
      engineVersion:
        manifest.engineVersion === null
          ? null
          : requireOpaqueId(manifest.engineVersion, "browser engine version"),
      driverId: requireOpaqueId(manifest.driverId, "browser driver id"),
      driverSchemaVersion: positiveSafeInteger(
        manifest.driverSchemaVersion,
        "browser driver schema version",
      ),
      profileCrypto: manifest.profileCrypto,
      platform: manifest.platform,
      architecture: manifest.architecture,
      tabs,
    },
  };
}

export function browserStateObjectKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value) > 2_048 ||
    !/^workspaces\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/browser-state\/[A-Za-z0-9._=-]+(?:\/[A-Za-z0-9._=-]+)*$/iu.test(
      value,
    )
  ) {
    throw new RangeError("browser state object key is invalid");
  }
  return value;
}

export function browserStateUploadGrant(value: unknown): BrowserStateUploadGrant {
  if (!isRecord(value) || !isRecord(value.requiredHeaders)) {
    throw new RangeError("browser state upload grant is invalid");
  }
  const url = boundedUrl(value.url);
  const parsed = new URL(url);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new RangeError("browser state upload URL is invalid");
  }
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value.requiredHeaders)) {
    if (
      (name !== "content-type" && name !== "x-ms-blob-type") ||
      typeof headerValue !== "string" ||
      /[\r\n]/u.test(headerValue)
    ) {
      throw new RangeError("browser state upload header is invalid");
    }
    headers[name] = headerValue;
  }
  if (Object.keys(headers).length < 1 || Object.keys(headers).length > 2) {
    throw new RangeError("browser state upload header count is invalid");
  }
  if (headers["content-type"] !== BROWSER_STATE_ARTIFACT_CONTENT_TYPE) {
    throw new RangeError("browser state upload content type is invalid");
  }
  return {
    url: parsed.toString(),
    requiredHeaders: headers,
    expiresAt: timestamp(value.expiresAt, "browser state upload expiry"),
  };
}

function browserStateDownloadGrant(value: unknown): BrowserStateDownloadGrant {
  if (!isRecord(value)) {
    throw new RangeError("browser state download grant is invalid");
  }
  const url = boundedUrl(value.url);
  const parsed = new URL(url);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new RangeError("browser state download URL is invalid");
  }
  return {
    url: parsed.toString(),
    expiresAt: timestamp(value.expiresAt, "browser state download expiry"),
  };
}

export function browserStateRestoreRequest(input: RestorePlacementBrowserStateInput): {
  wire: Record<string, unknown>;
  dataKey: Buffer;
  aad: Buffer;
} {
  if (input.format !== BROWSER_PROFILE_ARTIFACT_FORMAT) {
    throw new RangeError("browser state restore format is unsupported");
  }
  const dataKey = Buffer.from(exactBytes(input.dataKey, 32, "browser state data key"));
  const aad = Buffer.from(boundedBytes(input.aad, 1, 16 * 1024, "browser state associated data"));
  try {
    return {
      wire: {
        objectKey: browserStateObjectKey(input.objectKey),
        format: BROWSER_PROFILE_ARTIFACT_FORMAT,
        artifactDigest: sha256(input.artifactDigest, "browser state artifact digest"),
        contentDigest: sha256(input.contentDigest, "browser state content digest"),
        manifestDigest: sha256(input.manifestDigest, "browser state manifest digest"),
        sizeBytes: positiveSafeInteger(input.sizeBytes, "browser state artifact size"),
        dataKeyBase64: dataKey.toString("base64"),
        aadBase64: aad.toString("base64"),
        materialization: BrowserRevisionMaterialization.parse(input.materialization),
        download: browserStateDownloadGrant(input.download),
      },
      dataKey,
      aad,
    };
  } catch (error) {
    dataKey.fill(0);
    aad.fill(0);
    throw error;
  }
}

export function exactBytes(value: Uint8Array, length: number, label: string): Uint8Array {
  return boundedBytes(value, length, length, label);
}

export function boundedBytes(
  value: Uint8Array,
  minimum: number,
  maximum: number,
  label: string,
): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength < minimum || value.byteLength > maximum) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}
