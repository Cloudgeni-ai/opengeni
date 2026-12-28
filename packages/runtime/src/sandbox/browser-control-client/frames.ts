import { COMPUTER_SCREENSHOT_MAX_BYTES } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { type BrowserFrameMetadata, parseBrowserFrameMetadata } from "@opengeni/sdk";
import { createHash } from "node:crypto";
import { SHA256_PATTERN } from "./constants";
import { BrowserControlProtocolError, ComputerFrameEvidenceMismatchError } from "./errors";
import type {
  BrowserControlFrame,
  ComputerControlFrame,
  ComputerControlFrameMetadata,
  ExpectedBrowserFrameEvidence,
  ExpectedComputerFrameEvidence,
} from "./types";
import { isUuidString } from "./value-checks";

export function browserControlFrame(
  data: Uint8Array,
  headers: { get(name: string): string | null | undefined },
  expected: ExpectedBrowserFrameEvidence,
): BrowserControlFrame {
  if (data.byteLength < 1 || data.byteLength > 24 * 1024 * 1024) {
    throw new RangeError("browser frame exceeds its byte bound");
  }
  const get = (name: string): string | null => headers.get(name.toLowerCase()) ?? null;
  const mediaType = get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "image/jpeg" && mediaType !== "image/png") {
    throw new BrowserControlProtocolError("browser frame media type is invalid");
  }
  const metadataHeader = get("x-opengeni-browser-frame");
  if (
    !metadataHeader ||
    metadataHeader.length > 64 * 1024 ||
    !/^[A-Za-z0-9_-]+$/u.test(metadataHeader)
  ) {
    throw new BrowserControlProtocolError("browser frame metadata is invalid");
  }
  let metadata: BrowserFrameMetadata;
  try {
    metadata = parseBrowserFrameMetadata(
      JSON.parse(Buffer.from(metadataHeader, "base64url").toString("utf8")),
    );
  } catch {
    throw new BrowserControlProtocolError("browser frame metadata is invalid");
  }
  if (
    metadata.browserSessionId !== expected.browserSessionId ||
    metadata.controllerGeneration !== expected.controllerGeneration ||
    metadata.targetId !== expected.targetId ||
    metadata.mediaType !== mediaType
  ) {
    throw new BrowserControlProtocolError("browser frame evidence does not match its request");
  }
  return {
    data,
    mediaType,
    metadataHeader,
    metadata,
    ...(get("x-opengeni-browser-frame-note") === "inexact-scrollbars"
      ? { inexactScrollbars: true as const }
      : {}),
    ...hiddenScrolledHeightHeader(get("x-opengeni-browser-frame-hidden-scrolled-height")),
  };
}

/** Ignores an absent or malformed value: the note only adds detail. */
function hiddenScrolledHeightHeader(value: string | null | undefined): {
  hiddenScrolledHeight?: number;
} {
  if (!value || !/^[1-9][0-9]{0,8}$/.test(value)) return {};
  return { hiddenScrolledHeight: Number(value) };
}

export function computerControlFrame(
  data: Uint8Array,
  headers: { get(name: string): string | null | undefined },
  expected: ExpectedComputerFrameEvidence,
): ComputerControlFrame {
  if (data.byteLength < 1 || data.byteLength > COMPUTER_SCREENSHOT_MAX_BYTES) {
    throw new RangeError("computer frame exceeds its byte bound");
  }
  const get = (name: string): string | null => headers.get(name.toLowerCase()) ?? null;
  const mediaType = get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "image/jpeg" && mediaType !== "image/png") {
    throw new BrowserControlProtocolError("computer frame media type is invalid");
  }
  const metadataHeader = get("x-opengeni-computer-frame");
  if (
    !metadataHeader ||
    metadataHeader.length > 32 * 1024 ||
    !/^[A-Za-z0-9_-]+$/u.test(metadataHeader)
  ) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  return validateComputerControlFrameEvidence({ data, mediaType, metadataHeader }, expected);
}

export function validateComputerControlFrameEvidence(
  frame: Pick<ComputerControlFrame, "data" | "mediaType" | "metadataHeader">,
  expected: ExpectedComputerFrameEvidence,
): ComputerControlFrame {
  const metadata = decodeComputerControlFrameMetadataHeader(frame.metadataHeader);
  if (metadata.computerSessionId !== expected.computerSessionId) {
    throw new ComputerFrameEvidenceMismatchError("frame_session_mismatch");
  }
  if (metadata.targetId !== expected.targetId) {
    throw new ComputerFrameEvidenceMismatchError("frame_target_mismatch");
  }
  if (metadata.controllerGeneration !== expected.controllerGeneration) {
    throw new ComputerFrameEvidenceMismatchError("frame_controller_mismatch");
  }
  if (metadata.mediaType !== frame.mediaType) {
    throw new ComputerFrameEvidenceMismatchError("frame_media_mismatch");
  }
  const digest = createHash("sha256").update(frame.data).digest("hex");
  if (metadata.sha256 !== digest) {
    throw new ComputerFrameEvidenceMismatchError("frame_digest_mismatch");
  }
  return { ...frame, metadata };
}

export function decodeComputerControlFrameMetadataHeader(
  value: string,
): ComputerControlFrameMetadata {
  if (!value || value.length > 32 * 1024 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  if (!isRecord(decoded)) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  const allowed = new Set([
    "frameId",
    "computerSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "sequence",
    "mediaType",
    "width",
    "height",
    "capturedAt",
    "sha256",
  ]);
  if (Object.keys(decoded).some((key) => !allowed.has(key))) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  for (const key of [
    "frameId",
    "computerSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "mediaType",
    "capturedAt",
  ] as const) {
    const item = decoded[key];
    const maxBytes = key === "targetId" ? 512 : key === "capturedAt" ? 128 : 256;
    if (typeof item !== "string" || item.length < 1 || Buffer.byteLength(item) > maxBytes) {
      throw new BrowserControlProtocolError("computer frame metadata is invalid");
    }
  }
  if (typeof decoded.sha256 !== "string" || !SHA256_PATTERN.test(decoded.sha256)) {
    throw new ComputerFrameEvidenceMismatchError("frame_digest_mismatch");
  }
  if (
    !Number.isSafeInteger(decoded.sequence) ||
    Number(decoded.sequence) < 0 ||
    !boundedComputerFrameDimension(decoded.width, decoded.height)
  ) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  if (decoded.mediaType !== "image/jpeg" && decoded.mediaType !== "image/png") {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  if (!isUuidString(decoded.computerSessionId)) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  const controllerGeneration = decoded.controllerGeneration;
  if (
    typeof controllerGeneration !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(controllerGeneration)
  ) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  const capturedAt = decoded.capturedAt;
  if (typeof capturedAt !== "string" || !Number.isFinite(new Date(capturedAt).valueOf())) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  return decoded as ComputerControlFrameMetadata;
}

function boundedComputerFrameDimension(width: unknown, height: unknown): boolean {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    Number(width) > 0 &&
    Number(height) > 0 &&
    Number(width) <= 32_768 &&
    Number(height) <= 32_768 &&
    Number(width) * Number(height) <= 100_000_000
  );
}
