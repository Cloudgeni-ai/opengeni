import {
  COMPUTER_SCREENSHOT_MAX_DIMENSION,
  COMPUTER_SCREENSHOT_MAX_PIXELS,
  GENERATED_IMAGE_MAX_BYTES,
  GeneratedImageReceiptSchema,
  retainedGeneratedImageReferenceFromFile,
  sandboxShellPath,
  type GeneratedImageReceipt as ClosedGeneratedImageReceipt,
} from "@opengeni/contracts";
import {
  completeFileUpload,
  prepareGeneratedImageArtifact,
  recordGeneratedImageArtifactError,
  settleGeneratedImageArtifactReady,
  type Database,
  type GeneratedImageArtifact,
  type GeneratedImageSourceStrategy,
} from "@opengeni/db";
import { retryWhileMissing, type ObjectHead, type ObjectStorage } from "@opengeni/storage";
import { createHash } from "node:crypto";
import { ScreenshotValidationError } from "./retained-screenshots/image-formats";
import { validateRetainableSessionImage } from "./retained-screenshots/validation";
import { errorMessage, isRecord } from "@opengeni/contracts/values";

const GENERATED_IMAGE_MARKER = "generated_image";
const UPLOAD_INTENT_TTL_MS = 60 * 60_000;

export type GeneratedImageMediaType = "image/png" | "image/jpeg" | "image/webp";

export type ValidatedGeneratedImage = {
  bytes: Uint8Array;
  mediaType: GeneratedImageMediaType;
  extension: "png" | "jpg" | "webp";
  sizeBytes: number;
  sha256: string;
  width: number;
  height: number;
};

export type GeneratedImageOutput = {
  toolCallId: string;
  providerItemId: string | null;
  bytes: Uint8Array;
  declaredMediaType?: string;
};

/** What the agent reads when the image isn't at its receipt's `sandboxPath`. */
export const GENERATED_IMAGE_COPY_FAILED_NOTICE =
  "The image could not be copied into the sandbox and is not at its sandboxPath. If you need the file, call files__files_get_download_url with its artifactId as the fileId and download it with the shell.";

/** The receipt as the agent reads it. Apps only know the closed receipt, so
 * events carry it without the `notice`. */
export type GeneratedImageReceipt = ClosedGeneratedImageReceipt & {
  /** Only when the copy to `sandboxPath` failed. */
  notice?: string;
};

export type RetainedGeneratedImage = {
  receipt: GeneratedImageReceipt;
  artifact: GeneratedImageArtifact;
};

export class GeneratedImageValidationError extends Error {
  constructor(
    message: string,
    readonly reason?: ScreenshotValidationError["reason"],
  ) {
    super(message);
    this.name = "GeneratedImageValidationError";
  }
}

/** Extract the completed Responses hosted-tool payload before JSON serialization. */
export function generatedImageFromSdkEvent(event: unknown): GeneratedImageOutput | null {
  if (!event || typeof event !== "object") return null;
  const streamEvent = event as {
    type?: unknown;
    item?: { type?: unknown; rawItem?: unknown; id?: unknown };
  };
  if (streamEvent.type !== "run_item_stream_event") return null;
  const item = streamEvent.item;
  if (!item || item.type !== "tool_call_item") return null;
  if (!item.rawItem || typeof item.rawItem !== "object" || Array.isArray(item.rawItem)) return null;
  const raw = item.rawItem as Record<string, unknown>;
  if (
    raw.type !== "hosted_tool_call" ||
    raw.name !== "image_generation_call" ||
    raw.status !== "completed"
  ) {
    return null;
  }
  const providerData =
    raw.providerData && typeof raw.providerData === "object" && !Array.isArray(raw.providerData)
      ? (raw.providerData as Record<string, unknown>)
      : null;
  const encoded =
    typeof raw.output === "string"
      ? raw.output
      : typeof providerData?.result === "string"
        ? providerData.result
        : null;
  if (!encoded) return null;
  const providerItemId = raw.id ?? providerData?.id ?? item.id;
  const toolCallId = providerItemId;
  if (typeof toolCallId !== "string" || toolCallId.length === 0) return null;
  return {
    toolCallId,
    providerItemId: typeof providerItemId === "string" ? providerItemId : null,
    bytes: decodeGeneratedImageBase64(encoded),
  };
}

/** Classify the native terminal item independently from its current payload shape. */
export function isCompletedGeneratedImageSdkEvent(event: unknown): boolean {
  if (!isRecord(event) || event.type !== "run_item_stream_event") return false;
  const item = event.item;
  if (!isRecord(item) || item.type !== "tool_call_item" || !isRecord(item.rawItem)) return false;
  return (
    item.rawItem.type === "hosted_tool_call" &&
    item.rawItem.name === "image_generation_call" &&
    item.rawItem.status === "completed"
  );
}

export function generatedImagesFromHistory(
  history: ReadonlyArray<Record<string, unknown>>,
  retainedProviderItems?: Pick<ReadonlyMap<string, unknown>, "has">,
): GeneratedImageOutput[] {
  const outputs: GeneratedImageOutput[] = [];
  for (const item of history) {
    if (
      item.type !== "hosted_tool_call" ||
      item.name !== "image_generation_call" ||
      item.status !== "completed" ||
      typeof item.id !== "string" ||
      (typeof item.output !== "string" &&
        !(
          item.providerData &&
          typeof item.providerData === "object" &&
          !Array.isArray(item.providerData) &&
          typeof (item.providerData as Record<string, unknown>).result === "string"
        ))
    ) {
      continue;
    }
    if (retainedProviderItems?.has(item.id)) continue;
    if (generatedImageReceiptFromUnknown(item.output)) continue;
    outputs.push({
      toolCallId: item.id,
      providerItemId: item.id,
      bytes: decodeGeneratedImageBase64(
        typeof item.output === "string"
          ? item.output
          : ((item.providerData as Record<string, unknown>).result as string),
      ),
    });
  }
  return outputs;
}

/** Refuse to serialize a completed native item unless its bytes have a receipt. */
export function assertGeneratedImageHistoryRetained(
  history: ReadonlyArray<Record<string, unknown>>,
  receiptsByProviderItemId: Pick<ReadonlyMap<string, unknown>, "has">,
): void {
  for (const item of history) {
    if (
      item.type !== "hosted_tool_call" ||
      item.name !== "image_generation_call" ||
      item.status !== "completed"
    ) {
      continue;
    }
    if (
      typeof item.id !== "string" ||
      (!receiptsByProviderItemId.has(item.id) && !generatedImageReceiptFromUnknown(item.output))
    ) {
      throw new Error("Completed native image history has no retained-artifact receipt");
    }
  }
}

export function decodeGeneratedImageBase64(value: string): Uint8Array {
  if (value.length === 0 || value.length % 4 !== 0) {
    throw new GeneratedImageValidationError("generated image base64 has invalid length");
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const decodedBytes = (value.length / 4) * 3 - padding;
  if (decodedBytes <= 0 || decodedBytes > GENERATED_IMAGE_MAX_BYTES) {
    throw new GeneratedImageValidationError("generated image exceeds the byte limit");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new GeneratedImageValidationError("generated image base64 is malformed");
  }
  const lastSextet = base64Sextet(value.charCodeAt(value.length - padding - 1));
  if (
    (padding === 2 && (lastSextet & 0x0f) !== 0) ||
    (padding === 1 && (lastSextet & 0x03) !== 0)
  ) {
    throw new GeneratedImageValidationError("generated image base64 is non-canonical");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.byteLength !== decodedBytes) {
    throw new GeneratedImageValidationError("generated image base64 is non-canonical");
  }
  return bytes;
}

/** Validate signatures and dimensions; never trust provider-declared MIME metadata. */
export function validateGeneratedImage(input: {
  bytes: Uint8Array;
  declaredMediaType?: string;
}): ValidatedGeneratedImage {
  try {
    return validateRetainableSessionImage(
      {
        bytes: input.bytes,
        ...(input.declaredMediaType ? { declaredMediaType: input.declaredMediaType } : {}),
      },
      {
        maxBytes: GENERATED_IMAGE_MAX_BYTES,
        maxDimension: COMPUTER_SCREENSHOT_MAX_DIMENSION,
        maxPixels: COMPUTER_SCREENSHOT_MAX_PIXELS,
      },
    );
  } catch (error) {
    if (error instanceof ScreenshotValidationError) {
      throw new GeneratedImageValidationError(error.message, error.reason);
    }
    throw error;
  }
}

type GeneratedImageIdentityInput = {
  workspaceId: string;
  sessionId: string;
  turnId: string;
  providerId: string;
  providerBindingHash: string;
  toolCallId: string;
} & (
  | { sourceStrategy: "native_hosted"; providerItemId: string }
  | { sourceStrategy: "provider_adapter"; providerItemId: null }
);

export function generatedImageIdentity(input: GeneratedImageIdentityInput): {
  artifactId: string;
  uploadId: string;
  settlementKey: string;
} {
  const hash = createHash("sha256")
    .update("opengeni:generated-image:v2\0")
    .update(input.workspaceId)
    .update("\0")
    .update(input.sourceStrategy)
    .update("\0")
    .update(input.providerId)
    .update("\0")
    .update(input.providerBindingHash)
    .update("\0");
  if (input.sourceStrategy === "native_hosted") {
    hash.update(input.providerItemId);
  } else {
    hash
      .update(input.sessionId)
      .update("\0")
      .update(input.turnId)
      .update("\0")
      .update(input.toolCallId);
  }
  const settlementKey = hash.digest("hex");
  return {
    settlementKey,
    artifactId: uuidFromDigest(settlementKey, 0),
    uploadId: uuidFromDigest(settlementKey, 16),
  };
}

export async function retainGeneratedImage(input: {
  db: Database;
  objectStorage: ObjectStorage | null;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  sourceStrategy: GeneratedImageSourceStrategy;
  providerId: string;
  providerBindingHash: string;
  output: GeneratedImageOutput;
  /** The adapter operation completes, and is charged, as the image turns ready. */
  operation?: { operationId: string; operationKey: string };
  now?: Date;
}): Promise<RetainedGeneratedImage> {
  if (!input.objectStorage) {
    throw new Error("Generated image retention requires configured object storage");
  }
  const image = validateGeneratedImage(input.output);
  const identityInput = {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    providerId: input.providerId,
    providerBindingHash: input.providerBindingHash,
    toolCallId: input.output.toolCallId,
  };
  let identity: ReturnType<typeof generatedImageIdentity>;
  if (input.sourceStrategy === "native_hosted") {
    if (!input.output.providerItemId) {
      throw new Error("Native generated image has no provider item identity");
    }
    identity = generatedImageIdentity({
      ...identityInput,
      sourceStrategy: "native_hosted",
      providerItemId: input.output.providerItemId,
    });
  } else {
    if (input.output.providerItemId !== null) {
      throw new Error("Adapter-generated image cannot carry a native provider item identity");
    }
    identity = generatedImageIdentity({
      ...identityInput,
      sourceStrategy: "provider_adapter",
      providerItemId: null,
    });
  }
  const filename = `generated-image-${identity.artifactId}.${image.extension}`;
  const sandboxPath = `/workspace/generated-images/${filename}`;
  const objectKey = `workspaces/${input.workspaceId}/files/${identity.artifactId}/generated/${filename}`;
  const prepared = await prepareGeneratedImageArtifact(input.db, {
    artifactId: identity.artifactId,
    uploadId: identity.uploadId,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    attemptId: input.attemptId,
    settlementKey: identity.settlementKey,
    toolCallId: input.output.toolCallId,
    sourceStrategy: input.sourceStrategy,
    providerId: input.providerId,
    providerBindingHash: input.providerBindingHash,
    providerItemId: input.output.providerItemId,
    mediaType: image.mediaType,
    sizeBytes: image.sizeBytes,
    sha256: image.sha256,
    width: image.width,
    height: image.height,
    sandboxPath,
    filename,
    safeFilename: filename,
    bucket: input.objectStorage.bucket,
    objectKey,
    uploadExpiresAt: new Date((input.now ?? new Date()).getTime() + UPLOAD_INTENT_TTL_MS),
  });

  if (prepared.artifact.status === "ready") {
    return retainedGeneratedImageFromArtifact(prepared.artifact);
  }

  try {
    // A crash may leave the file complete while the correlation row is pending.
    // Verify and settle that state without rewriting the object.
    if (
      prepared.artifact.file.status !== "ready" ||
      prepared.artifact.uploadStatus !== "completed"
    ) {
      if (!(await input.objectStorage.fileExists(prepared.artifact.file))) {
        await input.objectStorage.putObject({
          key: objectKey,
          contentType: image.mediaType,
          body: image.bytes,
          sha256: image.sha256,
        });
      } else {
        await assertGeneratedImageObject(input.objectStorage, prepared.artifact.file, image);
      }
      await completeFileUpload(input.db, input.workspaceId, identity.uploadId);
    } else {
      await verifyReadyGeneratedImage(input.objectStorage, prepared.artifact, image);
    }
    const settled = await settleGeneratedImageArtifactReady(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      artifactId: identity.artifactId,
      settlementKey: identity.settlementKey,
      ...(input.operation ? { operation: input.operation } : {}),
    });
    return retainedGeneratedImageFromArtifact(settled);
  } catch (error) {
    await recordGeneratedImageArtifactError(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      artifactId: identity.artifactId,
      settlementKey: identity.settlementKey,
      error: errorMessage(error),
    }).catch(() => undefined);
    throw error;
  }
}

/** Replace provider bytes before they can enter event/history serialization. */
export function compactGeneratedImageHistory(
  history: Array<Record<string, unknown>>,
  receiptsByProviderItemId: ReadonlyMap<string, GeneratedImageReceipt>,
): Array<Record<string, unknown>> {
  if (receiptsByProviderItemId.size === 0) return history;
  return history.map((item) => {
    if (item.type !== "hosted_tool_call" || item.name !== "image_generation_call") return item;
    const id = typeof item.id === "string" ? item.id : null;
    const receipt = id ? receiptsByProviderItemId.get(id) : undefined;
    if (!receipt) return item;
    const existingReceipt = generatedImageReceiptFromUnknown(item.output);
    const providerDataContainsBytes =
      isRecord(item.providerData) && typeof item.providerData.result === "string";
    if (
      existingReceipt?.artifact.artifactId === receipt.artifact.artifactId &&
      !providerDataContainsBytes
    ) {
      return item;
    }
    // `output` stays the closed receipt: a worker without the notice accepts
    // nothing else there, and ignores the field beside it.
    const { notice, ...closed } = receipt;
    return {
      ...item,
      output: closed,
      ...(notice === undefined ? {} : { notice }),
      ...(item.providerData ? { providerData: withoutNativeImageResult(item.providerData) } : {}),
    };
  });
}

/** A native image item's receipt, with the notice stored beside it. */
function generatedImageReceiptFromHistoryItem(
  item: Record<string, unknown>,
): GeneratedImageReceipt | null {
  const receipt = generatedImageReceiptFromUnknown(item.output);
  return receipt && typeof item.notice === "string" ? { ...receipt, notice: item.notice } : receipt;
}

export function compactGeneratedImageSdkEvent(
  event: unknown,
  receipt: GeneratedImageReceipt,
): unknown {
  if (!event || typeof event !== "object") return event;
  const streamEvent = event as Record<string, unknown>;
  const item = streamEvent.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) return event;
  const itemRecord = item as Record<string, unknown>;
  const raw = itemRecord.rawItem;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return event;
  const rawRecord = raw as Record<string, unknown>;
  if (rawRecord.type !== "hosted_tool_call" || rawRecord.name !== "image_generation_call") {
    return event;
  }
  return {
    ...streamEvent,
    item: {
      ...itemRecord,
      rawItem: {
        ...rawRecord,
        output: withoutGeneratedImageNotice(receipt),
        ...(rawRecord.providerData
          ? { providerData: withoutNativeImageResult(rawRecord.providerData) }
          : {}),
      },
    },
  };
}

export function collectGeneratedImageReceipts(
  history: ReadonlyArray<Record<string, unknown>>,
  target: Map<string, GeneratedImageReceipt> = new Map(),
): Map<string, GeneratedImageReceipt> {
  for (const item of history) {
    if (item.type !== "hosted_tool_call" || item.name !== "image_generation_call") continue;
    if (typeof item.id !== "string") continue;
    const receipt = generatedImageReceiptFromHistoryItem(item);
    if (receipt) target.set(item.id, receipt);
  }
  return target;
}

/**
 * Project native image calls to one provider-neutral, cache-stable model fact.
 * The canonical hosted-tool item remains available to the UI, but its provider
 * id and compact receipt are never replayed as a counterfeit native result.
 */
export function projectGeneratedImageHistoryForModel(
  history: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  let changed = false;
  const projected: Array<Record<string, unknown>> = [];
  for (const item of history) {
    if (item.type !== "hosted_tool_call" || item.name !== "image_generation_call") {
      projected.push(item);
      continue;
    }
    const receipt = generatedImageReceiptFromHistoryItem(item);
    if (!receipt) {
      projected.push(item);
      continue;
    }
    changed = true;
    projected.push(generatedImageModelMessage(receipt));
  }
  return changed ? projected : history;
}

export function generatedImageReceiptFromUnknown(value: unknown): GeneratedImageReceipt | null {
  if (typeof value === "string" && value.length <= 4_096) {
    try {
      return generatedImageReceiptFromUnknown(JSON.parse(value));
    } catch {
      return null;
    }
  }
  // Function-tool results are durably normalized to the Agents SDK's typed
  // text envelope. Unwrap that canonical transport shape before validating the
  // closed receipt; otherwise a later turn sees the path in model history but
  // cannot discover the artifact that must be copied into its sandbox.
  if (
    isRecord(value) &&
    value.type === "text" &&
    typeof value.text === "string" &&
    value.text.length <= 4_096
  ) {
    return generatedImageReceiptFromUnknown(value.text);
  }
  if (!isRecord(value)) return null;
  const { notice, ...closed } = value;
  const parsed = GeneratedImageReceiptSchema.safeParse(closed);
  if (!parsed.success || !("notice" in value)) return parsed.success ? parsed.data : null;
  return typeof notice === "string" ? { ...parsed.data, notice } : null;
}

/** A tool's output for events: a receipt loses its notice, in whichever form
 * the output has. Any other output is returned as it is. */
export function withoutGeneratedImageNotice(output: unknown): unknown {
  const receipt = generatedImageReceiptFromUnknown(output);
  if (receipt?.notice === undefined) return output;
  const { notice: _notice, ...closed } = receipt;
  if (typeof output === "string") return JSON.stringify(closed);
  return isRecord(output) && output.type === "text"
    ? { ...output, text: JSON.stringify(closed) }
    : closed;
}

function generatedImageModelFact(receipt: GeneratedImageReceipt): string {
  return [
    "Generated image artifact:",
    `Artifact ID: ${receipt.artifact.artifactId}`,
    `Sandbox path: ${sandboxShellPath(receipt.sandboxPath)}`,
    `Format: ${receipt.artifact.contentType}`,
    `Dimensions: ${receipt.artifact.dimensions?.width ?? "?"}x${receipt.artifact.dimensions?.height ?? "?"}`,
    ...(receipt.notice ? [receipt.notice] : []),
  ].join("\n");
}

function generatedImageModelMessage(receipt: GeneratedImageReceipt): Record<string, unknown> {
  return { type: "message", role: "assistant", content: generatedImageModelFact(receipt) };
}

export function retainedGeneratedImageFromArtifact(
  artifact: GeneratedImageArtifact,
): RetainedGeneratedImage {
  const reference = retainedGeneratedImageReferenceFromFile({
    ...artifact.file,
    width: artifact.width,
    height: artifact.height,
  });
  if (!reference)
    throw new Error(`Ready generated image receipt is invalid: ${artifact.artifactId}`);
  return {
    artifact,
    receipt: {
      type: GENERATED_IMAGE_MARKER,
      artifact: reference,
      sandboxPath: artifact.sandboxPath,
    },
  };
}

/** Verify a recovered ready correlation against the immutable object metadata. */
export async function verifyReadyGeneratedImageArtifact(
  storage: ObjectStorage,
  artifact: GeneratedImageArtifact,
): Promise<void> {
  if (artifact.status !== "ready" || artifact.file.status !== "ready") {
    throw new Error("Generated image artifact is not durably ready");
  }
  await assertGeneratedImageObject(storage, artifact.file, {
    sizeBytes: artifact.sizeBytes,
    mediaType: artifact.mediaType as GeneratedImageMediaType,
    sha256: artifact.sha256,
  });
}

/**
 * Finish a crash-interrupted upload from immutable DB/object metadata without
 * provider replay. A missing object is not proof that generation failed: the
 * paid outcome remains unknown and the caller may check again later.
 */
export async function recoverGeneratedImageArtifact(input: {
  db: Database;
  storage: ObjectStorage;
  accountId: string;
  workspaceId: string;
  artifact: GeneratedImageArtifact;
  operation?: { operationId: string; operationKey: string };
}): Promise<GeneratedImageArtifact | null> {
  const { artifact } = input;
  if (artifact.status === "ready") {
    await verifyReadyGeneratedImageArtifact(input.storage, artifact);
    return artifact;
  }
  if (artifact.status !== "pending") return null;
  const recovered = await retryWhileMissing(async () => {
    if (!(await input.storage.fileExists(artifact.file))) return null;
    return artifact.file;
  });
  if (!recovered) return null;
  await assertGeneratedImageObject(input.storage, artifact.file, {
    sizeBytes: artifact.sizeBytes,
    mediaType: artifact.mediaType as GeneratedImageMediaType,
    sha256: artifact.sha256,
  });
  if (artifact.file.status !== "ready" || artifact.uploadStatus !== "completed") {
    if (!artifact.uploadId) return null;
    await completeFileUpload(input.db, input.workspaceId, artifact.uploadId);
  }
  return await settleGeneratedImageArtifactReady(input.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    artifactId: artifact.artifactId,
    settlementKey: artifact.settlementKey,
    ...(input.operation ? { operation: input.operation } : {}),
  });
}

async function verifyReadyGeneratedImage(
  storage: ObjectStorage,
  artifact: GeneratedImageArtifact,
  expected: ValidatedGeneratedImage,
): Promise<void> {
  await assertGeneratedImageObject(storage, artifact.file, expected);
  if (
    artifact.sizeBytes !== expected.sizeBytes ||
    artifact.sha256 !== expected.sha256 ||
    artifact.mediaType !== expected.mediaType ||
    artifact.width !== expected.width ||
    artifact.height !== expected.height
  ) {
    throw new Error("ready generated image metadata does not match provider bytes");
  }
}

async function assertGeneratedImageObject(
  storage: ObjectStorage,
  file: GeneratedImageArtifact["file"],
  expected: Pick<ValidatedGeneratedImage, "sizeBytes" | "mediaType" | "sha256">,
): Promise<void> {
  const head = await retryWhileMissing(async () => {
    if (!(await storage.fileExists(file))) return null;
    return await storage.headFile(file);
  });
  if (!head) throw new Error("generated image object is missing");
  assertStoredGeneratedImageHead(head, expected);
}

function assertStoredGeneratedImageHead(
  head: ObjectHead,
  expected: Pick<ValidatedGeneratedImage, "sizeBytes" | "mediaType" | "sha256">,
): void {
  if (head.ContentLength !== expected.sizeBytes)
    throw new Error("generated image object size mismatch");
  if (head.ContentType !== expected.mediaType)
    throw new Error("generated image object MIME mismatch");
  if (head.Metadata?.sha256 !== expected.sha256) {
    throw new Error("generated image object SHA-256 metadata mismatch");
  }
}

function uuidFromDigest(digest: string, startByte: number): string {
  const source = Buffer.from(digest, "hex");
  const bytes = new Uint8Array(source.subarray(startByte, startByte + 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function base64Sextet(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52;
  return code === 0x2b ? 62 : 63;
}

function withoutNativeImageResult(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { result: _result, ...rest } = value as Record<string, unknown>;
  return rest;
}
