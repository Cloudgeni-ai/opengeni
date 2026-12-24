import { isRecord } from "@opengeni/contracts/values";
import type { BrowserSessionAttachment } from "./browser-types";
import type { ComputerSessionAttachment } from "./computer-types";
import { BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES, BROWSER_FRAME_MAX_BYTES } from "./constants";
import { assertImageDimensions, imageDimensions, utf8Bytes } from "./image-dimensions";
import type { ComputerFrameStreamOptions, InteractionFrameStreamOptions } from "./transport";

export type BrowserFrameMetadata = {
  frameId: string;
  browserSessionId: string;
  controllerGeneration: string;
  targetId: string;
  targetGeneration: string;
  documentGeneration: string;
  sequence: number;
  mediaType: "image/jpeg" | "image/png";
  width: number;
  height: number;
  deviceScaleFactor: number;
  scrollX: number;
  scrollY: number;
  capturedAt: string;
};

export type BrowserFrame = BrowserFrameMetadata & {
  data: Uint8Array;
  /**
   * Set when a full-page capture could not keep the space of some scrollbars
   * (horizontal ones, or ones inside shadow trees), so content beside them
   * may be offset by up to a scrollbar's width.
   */
  inexactScrollbars?: true;
  /**
   * Set when a full-page capture left out content the page scrolls inside its
   * own areas (an app's main pane, a table): the most CSS px that one such
   * area holds below what it shows.
   */
  hiddenScrolledHeight?: number;
};

export type BrowserScreenshotOptions = {
  /** Capture the document content instead of the visible viewport. */
  fullPage?: boolean;
  format?: "jpeg" | "png";
  /** JPEG quality, from 1 to 100. Ignored for PNG. */
  quality?: number;
};

export type ComputerFrameMetadata = {
  frameId: string;
  computerSessionId: string;
  controllerGeneration: string;
  targetId: string;
  targetGeneration: string;
  sequence: number;
  mediaType: "image/jpeg" | "image/png";
  width: number;
  height: number;
  capturedAt: string;
  sha256: string;
  /** On a zoomed frame: the rectangle it shows, in the pixels of the
   *  `regionFrame` screenshot it was measured on. Its own pixels are
   *  `width`x`height`. */
  region?: ComputerFrameRegion;
  /** On a zoomed frame: the size of the screenshot `region` is measured in. */
  regionFrame?: ComputerFrameSize;
};

export type ComputerFrame = ComputerFrameMetadata & { data: Uint8Array };

/** A rectangle in the pixels of a screenshot of a target. */
export type ComputerFrameRegion = { x: number; y: number; width: number; height: number };

/** The pixel size of a screenshot of a target. */
export type ComputerFrameSize = { width: number; height: number };

export type ComputerScreenshotOptions = {
  /** Zoom: capture only this rectangle of a screenshot of the target, at up to
   *  the target's full resolution. The result is its own frame; pointer
   *  actions on it use its pixels. A server without zoom ignores it and
   *  returns the regular screenshot, whose metadata then has no `region`. */
  region?: ComputerFrameRegion;
  /** The size of the screenshot `region` was measured on. Defaults to the
   *  regular screenshot (the target fitted within 1024x768). */
  regionFrame?: ComputerFrameSize;
};

export type BrowserFrameStreamOptions = InteractionFrameStreamOptions;

/** Convert a short-lived HTTP attachment URL into its browser WebSocket URL. */
export function browserFrameSocketUrl(
  attachment: BrowserSessionAttachment,
  options: BrowserFrameStreamOptions = {},
): string {
  if (attachment.stream.kind !== "direct_websocket") {
    throw new Error("relay browser attachments are opened through the relay protocol");
  }
  const url = new URL(attachment.stream.url);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("browser frame attachment did not contain an HTTP or WebSocket URL");
  }
  upgradeMixedContentWebSocket(url);
  if (options.format !== undefined) url.searchParams.set("format", options.format);
  setBoundedIntegerQuery(url, "quality", options.quality, 1, 100);
  setBoundedIntegerQuery(url, "maxWidth", options.maxWidth, 1, 4_096);
  setBoundedIntegerQuery(url, "maxHeight", options.maxHeight, 1, 4_096);
  setBoundedIntegerQuery(url, "everyNthFrame", options.everyNthFrame, 1, 60);
  return url.toString();
}

/** Convert a direct ComputerSession attachment into its WebSocket URL. */
export function computerFrameSocketUrl(
  attachment: ComputerSessionAttachment,
  options: ComputerFrameStreamOptions = {},
): string {
  if (attachment.stream.kind !== "direct_websocket") {
    throw new Error("relay computer attachments are opened through the relay protocol");
  }
  const url = new URL(attachment.stream.url);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("computer frame attachment did not contain an HTTP or WebSocket URL");
  }
  upgradeMixedContentWebSocket(url);
  if (options.format !== undefined) url.searchParams.set("format", options.format);
  setBoundedIntegerQuery(url, "quality", options.quality, 1, 100);
  setBoundedIntegerQuery(url, "maxWidth", options.maxWidth, 1, 4_096);
  setBoundedIntegerQuery(url, "maxHeight", options.maxHeight, 1, 4_096);
  setBoundedIntegerQuery(url, "everyNthFrame", options.everyNthFrame, 1, 60);
  return url.toString();
}

/** Decode one bounded binary frame message from the placement controller. */
export function decodeBrowserFrameMessage(message: ArrayBuffer | Uint8Array): BrowserFrame {
  const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
  if (
    bytes.byteLength < 5 ||
    bytes.byteLength > 4 + BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES + BROWSER_FRAME_MAX_BYTES
  ) {
    throw new Error("browser frame message is truncated or too large");
  }
  const metadataLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    0,
    false,
  );
  if (
    metadataLength < 1 ||
    metadataLength > BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES ||
    metadataLength + 4 >= bytes.byteLength
  ) {
    throw new Error("browser frame metadata length is invalid");
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4, 4 + metadataLength)),
    );
  } catch {
    throw new Error("browser frame metadata is invalid JSON");
  }
  const metadata = parseBrowserFrameMetadata(value);
  const data = bytes.slice(4 + metadataLength);
  if (data.byteLength < 1 || data.byteLength > BROWSER_FRAME_MAX_BYTES) {
    throw new Error("browser frame image is empty or too large");
  }
  const dimensions = imageDimensions(data, metadata.mediaType);
  if (dimensions.width !== metadata.width || dimensions.height !== metadata.height) {
    throw new Error("browser frame image dimensions do not match metadata");
  }
  return { ...metadata, data };
}

/** Decode and authenticate one bounded ComputerSession frame. Computer frames
 * carry a content digest because native capture adapters may cross process and
 * relay boundaries before reaching the SDK. */
export async function decodeComputerFrameMessage(
  message: ArrayBuffer | Uint8Array,
): Promise<ComputerFrame> {
  const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
  if (
    bytes.byteLength < 5 ||
    bytes.byteLength > 4 + BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES + BROWSER_FRAME_MAX_BYTES
  ) {
    throw new Error("computer frame message is truncated or too large");
  }
  const metadataLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    0,
    false,
  );
  if (
    metadataLength < 1 ||
    metadataLength > BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES ||
    metadataLength + 4 >= bytes.byteLength
  ) {
    throw new Error("computer frame metadata length is invalid");
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4, 4 + metadataLength)),
    );
  } catch {
    throw new Error("computer frame metadata is invalid JSON");
  }
  const metadata = parseComputerFrameMetadata(value);
  const data = bytes.slice(4 + metadataLength);
  if (data.byteLength < 1 || data.byteLength > BROWSER_FRAME_MAX_BYTES) {
    throw new Error("computer frame image is empty or too large");
  }
  const dimensions = imageDimensions(data, metadata.mediaType);
  if (dimensions.width !== metadata.width || dimensions.height !== metadata.height) {
    throw new Error("computer frame image dimensions do not match metadata");
  }
  if ((await sha256Hex(data)) !== metadata.sha256) {
    throw new Error("computer frame digest does not match image");
  }
  return { ...metadata, data };
}

export function parseBrowserFrameMetadata(value: unknown): BrowserFrameMetadata {
  if (!isRecord(value)) throw new Error("browser frame metadata is invalid");
  const allowed = new Set([
    "frameId",
    "browserSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "documentGeneration",
    "sequence",
    "mediaType",
    "width",
    "height",
    "deviceScaleFactor",
    "scrollX",
    "scrollY",
    "capturedAt",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error("browser frame metadata contains unknown fields");
  }
  const strings = [
    "frameId",
    "browserSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "documentGeneration",
    "mediaType",
    "capturedAt",
  ] as const;
  for (const key of strings) {
    const item = value[key];
    const max = key === "targetId" ? 512 : key === "capturedAt" ? 128 : 256;
    if (typeof item !== "string" || item.length < 1 || utf8Bytes(item) > max) {
      throw new Error("browser frame metadata is invalid");
    }
  }
  const numbers = [
    "sequence",
    "width",
    "height",
    "deviceScaleFactor",
    "scrollX",
    "scrollY",
  ] as const;
  for (const key of numbers) {
    if (typeof value[key] !== "number" || !Number.isFinite(value[key])) {
      throw new Error("browser frame metadata is invalid");
    }
  }
  const metadata = value as unknown as BrowserFrameMetadata;
  if (
    !Number.isSafeInteger(metadata.sequence) ||
    metadata.sequence < 0 ||
    !Number.isSafeInteger(metadata.width) ||
    !Number.isSafeInteger(metadata.height)
  ) {
    throw new Error("browser frame metadata integers are invalid");
  }
  assertImageDimensions(metadata.width, metadata.height);
  if (
    metadata.deviceScaleFactor <= 0 ||
    metadata.deviceScaleFactor > 16 ||
    Math.abs(metadata.scrollX) > 1_000_000_000 ||
    Math.abs(metadata.scrollY) > 1_000_000_000
  ) {
    throw new Error("browser frame geometry metadata is invalid");
  }
  if (metadata.mediaType !== "image/jpeg" && metadata.mediaType !== "image/png") {
    throw new Error("browser frame media type is invalid");
  }
  if (!isUuid(metadata.browserSessionId)) throw new Error("browser frame session id is invalid");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(metadata.controllerGeneration)) {
    throw new Error("browser frame controller generation is invalid");
  }
  if (!Number.isFinite(new Date(metadata.capturedAt).valueOf())) {
    throw new Error("browser frame timestamp is invalid");
  }
  return metadata;
}

export function parseComputerFrameMetadata(value: unknown): ComputerFrameMetadata {
  if (!isRecord(value)) throw new Error("computer frame metadata is invalid");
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
    "region",
    "regionFrame",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error("computer frame metadata contains unknown fields");
  }
  const strings = [
    "frameId",
    "computerSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "mediaType",
    "capturedAt",
    "sha256",
  ] as const;
  for (const key of strings) {
    const item = value[key];
    const max = key === "targetId" ? 512 : key === "capturedAt" ? 128 : 256;
    if (typeof item !== "string" || item.length < 1 || utf8Bytes(item) > max) {
      throw new Error("computer frame metadata is invalid");
    }
  }
  const metadata = value as unknown as ComputerFrameMetadata;
  if (
    !Number.isSafeInteger(metadata.sequence) ||
    metadata.sequence < 0 ||
    !Number.isSafeInteger(metadata.width) ||
    !Number.isSafeInteger(metadata.height)
  ) {
    throw new Error("computer frame metadata integers are invalid");
  }
  assertImageDimensions(metadata.width, metadata.height);
  if (metadata.mediaType !== "image/jpeg" && metadata.mediaType !== "image/png") {
    throw new Error("computer frame media type is invalid");
  }
  if (!isUuid(metadata.computerSessionId)) {
    throw new Error("computer frame session id is invalid");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(metadata.controllerGeneration)) {
    throw new Error("computer frame controller generation is invalid");
  }
  if (!Number.isFinite(new Date(metadata.capturedAt).valueOf())) {
    throw new Error("computer frame timestamp is invalid");
  }
  if (!/^[0-9a-f]{64}$/u.test(metadata.sha256)) {
    throw new Error("computer frame digest is invalid");
  }
  if (metadata.region !== undefined && !isComputerFrameRegion(metadata.region)) {
    throw new Error("computer frame region is invalid");
  }
  if (metadata.regionFrame !== undefined && !isComputerFrameSize(metadata.regionFrame)) {
    throw new Error("computer frame region size is invalid");
  }
  return metadata;
}

function isComputerFrameSize(value: unknown): value is ComputerFrameSize {
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).length === 2 &&
    (["width", "height"] as const).every(
      (key) => typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] > 0,
    )
  );
}

function isComputerFrameRegion(value: unknown): value is ComputerFrameRegion {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 4 &&
    (["x", "y", "width", "height"] as const).every(
      (key) => typeof value[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0,
    )
  );
}

export function decodeComputerFrameMetadataHeader(value: string): ComputerFrameMetadata {
  if (!value || value.length > 32 * 1024 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error("computer frame metadata header is invalid");
  }
  const normalized = value.replace(/-/gu, "+").replace(/_/gu, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  let decoded: string;
  try {
    decoded = atob(padded);
  } catch {
    throw new Error("computer frame metadata header is invalid");
  }
  const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  let metadata: unknown;
  try {
    metadata = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("computer frame metadata header is invalid");
  }
  return parseComputerFrameMetadata(metadata);
}

function upgradeMixedContentWebSocket(url: URL): void {
  const protocol = (globalThis as { location?: { protocol?: string } }).location?.protocol;
  if (protocol === "https:" && url.protocol === "ws:") url.protocol = "wss:";
}

function setBoundedIntegerQuery(
  url: URL,
  name: string,
  value: number | undefined,
  min: number,
  max: number,
): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`browser frame ${name} must be an integer between ${min} and ${max}`);
  }
  url.searchParams.set(name, String(value));
}

async function sha256Hex(value: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("computer frame digest verification is unavailable");
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  const digest = new Uint8Array(await subtle.digest("SHA-256", copy));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}
