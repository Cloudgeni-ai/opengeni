import {
  COMPUTER_SCREENSHOT_RETENTION_MS,
  MODEL_FILE_OMITTED_TEXT,
  RECORDING_AUDIO_V2_FILENAMES,
  type RetainedArtifactMetadata,
  RetainedArtifactMetadataSchema,
  type RetainedArtifactReference,
  type RetainedOutputUnavailableReason,
  type RetainedSessionMediaKind,
  retainedRecordingExcerptReferenceFromFile,
  retainedScreenshotReferenceFromFile,
  retainedSessionMediaKeptWithSession,
  retainedSessionMediaKindFromObjectKey,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type Database,
  type RetainedScreenshotArtifact,
  RetainedScreenshotQuotaExceededError,
  getRetainedScreenshotArtifact,
  getRetainedScreenshotArtifactForToolCall,
  getSessionRetainedScreenshotArtifacts,
  getWithheldRetainedScreenshotArtifactIdForToolCall,
  isDatabasePersistenceFailure,
  isSessionEventPersistenceError,
  prepareRetainedScreenshotArtifact,
  recordRetainedScreenshotArtifactError,
  settleRetainedScreenshotArtifactReady,
} from "@opengeni/db";
import {
  ObjectBodyIncompleteError,
  type ObjectStorage,
  retryWhileMissing,
} from "@opengeni/storage";
import { createHash } from "node:crypto";
import { requesterUnavailableReceiptText } from "../requester-unavailable-receipt";
import { retainedAttachmentReadError } from "../retained-image-unavailable";
import { type ValidatedSessionAudio, validateRetainableSessionAudio } from "./audio";
import {
  historyCallId,
  historyEntryFile,
  historyEntryImage,
  historyOutputEntries,
  isInlineAudioFile,
  isRetainedAudioEntry,
  isRetainedImageMarker,
  retainedReceipt,
} from "./image-content";
import { ScreenshotValidationError } from "./image-formats";
import type { TypedScreenshotToolOutput } from "./inline-images";
import { type ValidatedSessionImage, validateRetainableSessionImage } from "./validation";

/**
 * Object reads for one history run concurrently, so one slow storage read
 * delays the history by its own latency instead of stalling every image
 * after it. Matches the model attachment projection's read concurrency.
 */
export const RETAINED_SCREENSHOT_READ_CONCURRENCY = 8;

/**
 * Pauses before reading a found image again after its body failed. A dropped
 * connection recovers within them; a replica that lost the image's data fails
 * every read, and the image is then treated as no longer retained.
 */
export const RETAINED_SCREENSHOT_INCOMPLETE_READ_RETRY_DELAYS_MS = [100, 400] as const;

export function retainedScreenshotIdentity(input: {
  sessionId: string;
  turnId: string;
  attemptId: string;
  toolCallId: string;
  toolOutputId: string;
  kind?: RetainedSessionMediaKind | undefined;
}): { artifactId: string; settlementKey: string } {
  const settlementKey = createHash("sha256")
    .update(
      input.kind === "browser_screenshot"
        ? "opengeni:browser-screenshot:v1\0"
        : input.kind === "recording_audio"
          ? "opengeni:recording-audio:v1\0"
          : input.kind === "recording_frame"
            ? "opengeni:recording-frame:v1\0"
            : "opengeni:computer-screenshot:v1\0",
    )
    .update(input.sessionId)
    .update("\0")
    .update(input.turnId)
    .update("\0")
    .update(input.attemptId)
    .update("\0")
    .update(input.toolCallId)
    .update("\0")
    .update(input.toolOutputId)
    .digest("hex");
  const uuidBytes = new Uint8Array(Buffer.from(settlementKey.slice(0, 32), "hex"));
  uuidBytes[6] = (uuidBytes[6]! & 0x0f) | 0x80;
  uuidBytes[8] = (uuidBytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(uuidBytes).toString("hex");
  return {
    artifactId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    settlementKey,
  };
}

/** Deterministic fail-closed receipt installed before retention can perform I/O. */
export function unavailableRetainedSessionImage(input: {
  sessionId: string;
  turnId: string;
  attemptId: string;
  toolCallId: string;
  toolOutputId: string;
  reason: RetainedOutputUnavailableReason;
  kind?: RetainedSessionMediaKind | undefined;
}): RetainedArtifactMetadata {
  const identity = retainedScreenshotIdentity(input);
  return unavailable(identity.artifactId, input.reason);
}

export async function retainSessionScreenshot(input: {
  db: Database;
  objectStorage: ObjectStorage | null;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  output: TypedScreenshotToolOutput;
  /**
   * Screenshots are kept for a fixed time; recording excerpts
   * (`recording_audio`, `recording_frame`) are kept with their chat, or for
   * `retentionMs` when the workspace's audio retention sets one.
   */
  kind?: RetainedSessionMediaKind | undefined;
  now?: Date;
  retentionMs?: number;
  /** The workspace's retained-image limit; see `retainedImageWorkspaceQuotaBytes`. */
  workspaceQuotaBytes: number;
}): Promise<RetainedArtifactMetadata> {
  const identity = retainedScreenshotIdentity({
    sessionId: input.sessionId,
    turnId: input.turnId,
    attemptId: input.attemptId,
    toolCallId: input.output.callId,
    toolOutputId: input.output.toolOutputId,
    kind: input.kind,
  });
  let screenshot: (ValidatedSessionImage | ValidatedSessionAudio) & {
    width: number | null;
    height: number | null;
  };
  try {
    if (input.kind === "recording_audio") {
      screenshot = {
        ...validateRetainableSessionAudio({
          bytes: input.output.bytes,
          declaredMediaType: input.output.mediaType,
        }),
        width: null,
        height: null,
      };
    } else {
      screenshot = validateRetainableSessionImage({
        bytes: input.output.bytes,
        declaredMediaType: input.output.mediaType,
      });
      if (input.kind === "recording_frame" && screenshot.mediaType !== "image/jpeg") {
        throw new ScreenshotValidationError("unsupported", "recording frames are JPEG");
      }
    }
  } catch (error) {
    if (error instanceof ScreenshotValidationError) {
      return unavailable(identity.artifactId, error.reason);
    }
    throw error;
  }
  if (!input.objectStorage) return unavailable(identity.artifactId, "missing_storage");

  const now = input.now ?? new Date();
  // Recording excerpts stay until their chat is deleted (the session delete
  // detaches the row and the reaper removes its object), or until the
  // workspace's audio retention passes, which the reaper's expiry handles.
  const keptWithSession =
    input.kind !== undefined && retainedSessionMediaKeptWithSession(input.kind);
  const retentionExpiresAt = keptWithSession
    ? input.retentionMs === undefined
      ? null
      : new Date(now.getTime() + input.retentionMs)
    : new Date(now.getTime() + (input.retentionMs ?? COMPUTER_SCREENSHOT_RETENTION_MS));
  const objectName =
    input.kind === "browser_screenshot"
      ? "browser-screenshot"
      : input.kind === "recording_audio"
        ? "recording-audio"
        : input.kind === "recording_frame"
          ? "recording-frame"
          : "session-image";
  const objectKey = `workspaces/${input.workspaceId}/files/${identity.artifactId}/retained/${objectName}.${screenshot.extension}`;
  let prepared: RetainedScreenshotArtifact;
  try {
    prepared = (
      await prepareRetainedScreenshotArtifact(input.db, {
        artifactId: identity.artifactId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        attemptId: input.attemptId,
        settlementKey: identity.settlementKey,
        toolCallId: input.output.callId,
        toolOutputId: input.output.toolOutputId,
        mediaType: screenshot.mediaType,
        sizeBytes: screenshot.sizeBytes,
        sha256: screenshot.sha256,
        width: screenshot.width,
        height: screenshot.height,
        retentionExpiresAt,
        bucket: input.objectStorage.bucket,
        objectKey,
        ...(keptWithSession
          ? {
              filename: `${objectName}-${identity.artifactId}.${screenshot.extension}`,
              followsChatVisibility: true,
            }
          : {}),
        workspaceQuotaBytes: input.workspaceQuotaBytes,
      })
    ).artifact;
  } catch (error) {
    if (error instanceof RetainedScreenshotQuotaExceededError) {
      return unavailable(identity.artifactId, "quota_exceeded");
    }
    if (isSessionEventPersistenceError(error) || isDatabasePersistenceFailure(error)) {
      return unavailable(identity.artifactId, "pending");
    }
    throw error;
  }

  if (prepared.status === "ready") {
    return reference(prepared);
  }
  if (prepared.status !== "pending" && prepared.status !== "reconciling") {
    return unavailable(identity.artifactId, unavailableReasonForStatus(prepared.status));
  }

  try {
    await input.objectStorage.putObject({
      key: objectKey,
      contentType: screenshot.mediaType,
      body: screenshot.bytes,
      sha256: screenshot.sha256,
    });
  } catch (error) {
    await recordRetainedScreenshotArtifactError(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      artifactId: identity.artifactId,
      settlementKey: identity.settlementKey,
      error: errorMessage(error),
    }).catch(() => undefined);
    return unavailable(identity.artifactId, "storage_write_failed");
  }

  try {
    const settled = await settleRetainedScreenshotArtifactReady(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      artifactId: identity.artifactId,
      settlementKey: identity.settlementKey,
    });
    return reference(settled);
  } catch (error) {
    // PUT completed. If a concurrent cascade removed the deterministic intent,
    // compensate the now-unreferenced key. Otherwise leave the pending row for
    // exact retry/background reconciliation instead of deleting live truth.
    const stillReferenced = await getRetainedScreenshotArtifact(
      input.db,
      input.workspaceId,
      input.sessionId,
      identity.artifactId,
    ).catch(() => undefined);
    if (stillReferenced?.status === "ready") {
      return reference(stillReferenced);
    }
    if (
      stillReferenced === null ||
      stillReferenced?.status === "cleanup_queued" ||
      stillReferenced?.status === "cleanup_pending" ||
      stillReferenced?.status === "failed" ||
      stillReferenced?.status === "expired" ||
      stillReferenced?.status === "deleted"
    ) {
      await input.objectStorage.deleteObject(objectKey).catch(() => undefined);
    } else if (stillReferenced) {
      await recordRetainedScreenshotArtifactError(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        artifactId: identity.artifactId,
        settlementKey: identity.settlementKey,
        error: errorMessage(error),
      }).catch(() => undefined);
    }
    return unavailable(identity.artifactId, "pending");
  }
}

/** Existing computer callers keep their stable entry point. */
export const retainComputerScreenshot = retainSessionScreenshot;

/**
 * Materialize canonical receipts to the exact SDK input_image data URL shape.
 * Missing/deleted/expired/corrupt bytes fail closed; no item is omitted,
 * reordered, rewritten in storage, or converted to text.
 */
export async function materializeRetainedScreenshotHistory(input: {
  db: Database;
  objectStorage: ObjectStorage | null;
  workspaceId: string;
  sessionId: string;
  history: Array<Record<string, unknown>>;
  now?: Date;
  /**
   * Whether this request's model and route take audio input. Without it a
   * retained audio excerpt projects as a short text receipt. `v2` keeps
   * the old projection for files from before subscription audio support.
   */
  audioInput?: boolean | "v2";
}): Promise<Array<Record<string, unknown>>> {
  return await materializeRetainedScreenshotHistoryWithCache(input, new Map());
}

/**
 * One retained image's stored bytes, or null when they are gone: missing after
 * the visibility wait, or found but never delivered intact on any read.
 */
async function readRetainedImageObject(
  storage: ObjectStorage,
  objectKey: string,
  artifactId: string,
): Promise<{ bytes: Uint8Array } | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await retryWhileMissing(async () => storage.getObjectBytes(objectKey));
    } catch (error) {
      if (!(error instanceof ObjectBodyIncompleteError)) {
        // Waits out an unreachable store; fails at once when storage refuses.
        throw retainedAttachmentReadError([artifactId], error);
      }
      const delayMs = RETAINED_SCREENSHOT_INCOMPLETE_READ_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) return null;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function materializeRetainedScreenshotHistoryWithCache(
  input: {
    db: Database;
    objectStorage: ObjectStorage | null;
    workspaceId: string;
    sessionId: string;
    history: Array<Record<string, unknown>>;
    now?: Date;
    audioInput?: boolean | "v2";
  },
  // A null entry records an image whose pixels this requester cannot receive:
  // file authority withholds it, or it is no longer retained.
  cache: Map<string, string | null>,
): Promise<Array<Record<string, unknown>>> {
  const now = input.now ?? new Date();
  // An image that is not retained (never stored, expired, deleted, missing or
  // invalid) projects as the same neutral receipt as a withheld image. The
  // turn that captured it already saw its pixels; failing every later turn of
  // the session because the bytes are gone would leave it permanently stuck.
  // That includes an object the store still lists but whose bytes never arrive
  // intact on repeated reads (its data was lost). Transient database or
  // storage errors still throw so the turn retries; a storage error throws as
  // a retained-attachment error (see retainedAttachmentReadError), so it is
  // not mistaken for the model provider failing.
  const unretained = (artifactId: string) => {
    cache.set(artifactId, null);
    return null;
  };
  type MarkerReceipt = RetainedArtifactMetadata | "unrecoverable" | null;
  const resolveReceiptForMarker = async (
    marker: unknown,
    callId: string | null,
  ): Promise<MarkerReceipt> => {
    if (!isRetainedImageMarker(marker)) return null;
    const receipt = retainedReceipt(marker.artifact);
    if (receipt) return receipt;
    // Older canonical history could truncate the artifact UUID and reason as
    // ordinary text. Recover only from this exact session and an unambiguous
    // tool call; otherwise project a neutral receipt without any image.
    if (!callId) return "unrecoverable";
    const artifact = await getRetainedScreenshotArtifactForToolCall(
      input.db,
      input.workspaceId,
      input.sessionId,
      callId,
    );
    if (artifact) return reference(artifact);
    // The exact screenshot may exist with its file withheld from this requester.
    // Carry only its id; dataUrlForReceipt re-applies the withheld lifecycle checks.
    const withheldId = await getWithheldRetainedScreenshotArtifactIdForToolCall(
      input.db,
      input.workspaceId,
      input.sessionId,
      callId,
    );
    if (!withheldId) return "unrecoverable";
    return unavailable(withheldId, "pending");
  };
  // The prefetch walk and the projection walk see the same marker objects;
  // resolve each once so legacy tool-call lookups are not repeated.
  const receiptsByMarker = new WeakMap<object, Promise<MarkerReceipt>>();
  const receiptForMarker = (marker: unknown, callId: string | null): Promise<MarkerReceipt> => {
    if (!isRetainedImageMarker(marker)) return Promise.resolve(null);
    let receipt = receiptsByMarker.get(marker);
    if (!receipt) {
      receipt = resolveReceiptForMarker(marker, callId);
      receiptsByMarker.set(marker, receipt);
    }
    return receipt;
  };
  /**
   * The retained row for an uncached image, or null after caching it as not
   * receivable. A row the caller already loaded for this session is reused.
   */
  const retainedArtifactForReceipt = async (
    receipt: RetainedArtifactMetadata,
    loaded?: RetainedScreenshotArtifact,
  ): Promise<RetainedScreenshotArtifact | null> => {
    if (!input.objectStorage) return unretained(receipt.artifactId);
    const artifact =
      loaded ??
      (await getRetainedScreenshotArtifact(
        input.db,
        input.workspaceId,
        input.sessionId,
        receipt.artifactId,
      ));
    // No readable row: never retained, already reaped, or, in a shared
    // session, another participant's private image whose file is hidden
    // from this requester. All become the same neutral receipt: no bytes,
    // no fetch hint, and no new access.
    if (!artifact) return unretained(receipt.artifactId);
    if (
      artifact.status !== "ready" ||
      (artifact.retentionExpiresAt !== null &&
        artifact.retentionExpiresAt.getTime() <= now.getTime())
    ) {
      return unretained(receipt.artifactId);
    }
    return artifact;
  };
  /** Read, verify and cache one retained image's pixels (or audio excerpt) as a data URL. */
  const dataUrlForArtifact = async (
    receipt: RetainedArtifactMetadata,
    artifact: RetainedScreenshotArtifact,
  ): Promise<string | null> => {
    const object = await readRetainedImageObject(
      input.objectStorage!,
      artifact.file.objectKey,
      receipt.artifactId,
    );
    if (!object) return unretained(receipt.artifactId);
    const bytes = object.bytes;
    let validated: {
      bytes: Uint8Array;
      mediaType: string;
      sizeBytes: number;
      sha256: string;
      width: number | null;
      height: number | null;
    };
    try {
      validated =
        retainedSessionMediaKindFromObjectKey(artifact.file.objectKey) === "recording_audio"
          ? {
              ...validateRetainableSessionAudio({ bytes, declaredMediaType: artifact.mediaType }),
              width: null,
              height: null,
            }
          : validateRetainableSessionImage({
              bytes,
              declaredMediaType: artifact.mediaType,
            });
    } catch (error) {
      if (error instanceof ScreenshotValidationError) {
        return unretained(receipt.artifactId);
      }
      throw error;
    }
    if (
      validated.sizeBytes !== artifact.sizeBytes ||
      validated.sha256 !== artifact.sha256 ||
      validated.width !== artifact.width ||
      validated.height !== artifact.height ||
      (receipt.available &&
        (receipt.sha256 !== artifact.sha256 || receipt.originalBytes !== artifact.sizeBytes))
    ) {
      return unretained(receipt.artifactId);
    }
    const dataUrl = `data:${validated.mediaType};base64,${Buffer.from(validated.bytes).toString("base64")}`;
    cache.set(receipt.artifactId, dataUrl);
    return dataUrl;
  };
  /** The image as a data URL, or null when this requester cannot receive its pixels. */
  const dataUrlForReceipt = async (receipt: RetainedArtifactMetadata): Promise<string | null> => {
    const cached = cache.get(receipt.artifactId);
    if (cached !== undefined) return cached;
    const artifact = await retainedArtifactForReceipt(receipt);
    return artifact ? await dataUrlForArtifact(receipt, artifact) : null;
  };
  const withheldReceiptText = (receipt: RetainedArtifactMetadata) =>
    requesterUnavailableReceiptText(`Image: retained artifactId=${receipt.artifactId}`, "image");
  const withheldAudioText = (receipt: RetainedArtifactMetadata) =>
    requesterUnavailableReceiptText(`Audio: retained artifactId=${receipt.artifactId}`, "audio");
  const unheardAudioText = (receipt: RetainedArtifactMetadata) =>
    `[Audio excerpt ${receipt.artifactId}: this model cannot take audio input here, so it is not included.]`;
  // A recording excerpt this chat once received whose bytes are gone: its
  // stored expiry passed, the reaper expired it under a shorter workspace
  // setting, the workspace's storage quota evicted it, its bytes failed their
  // integrity check, or it was deleted. The text names no reason, so it is
  // true in each case. Excerpts follow their chat's visibility, so a reader
  // of this history was never withheld one; losing it is final. Every request
  // from then on projects this same text, so the item changes once and never
  // comes back. The receipt is in this history already, so saying so reveals
  // nothing new.
  const expiredExcerptText = (receipt: RetainedArtifactMetadata): string | null => {
    if (!receipt.available) return null;
    if (receipt.kind !== "recording_audio" && receipt.kind !== "recording_frame") return null;
    const noun = receipt.kind === "recording_audio" ? "Audio excerpt" : "Frame";
    return `[${noun} ${receipt.artifactId} is no longer kept. If its recording is still kept, fetch that stretch from it again.]`;
  };
  const unrecoverableReceiptText = requesterUnavailableReceiptText("Image: retained", "image");
  const hearsAudio = (entry: unknown) => {
    if (input.audioInput !== "v2") return input.audioInput === true;
    const filename = (entry as Record<string, unknown>).filename;
    return (
      filename === RECORDING_AUDIO_V2_FILENAMES["audio/mpeg"] ||
      filename === RECORDING_AUDIO_V2_FILENAMES["audio/wav"]
    );
  };
  const materializeEntry = async (entry: unknown, callId: string | null): Promise<unknown> => {
    // An excerpt that couldn't be retained stayed inline. Before the
    // upgrade the file projection replaced it with this exact note.
    if (input.audioInput === "v2" && isInlineAudioFile(entry) && !hearsAudio(entry))
      return { type: "input_text", text: MODEL_FILE_OMITTED_TEXT };
    if (isRetainedAudioEntry(entry)) {
      const receipt = await receiptForMarker(historyEntryFile(entry), callId);
      if (!receipt) return entry;
      if (receipt === "unrecoverable") {
        return {
          type: "input_text",
          text: requesterUnavailableReceiptText("Audio: retained", "audio"),
        };
      }
      if (!hearsAudio(entry)) return { type: "input_text", text: unheardAudioText(receipt) };
      const dataUrl = await dataUrlForReceipt(receipt);
      if (dataUrl !== null) return { ...(entry as Record<string, unknown>), file: dataUrl };
      return {
        type: "input_text",
        text: expiredExcerptText(receipt) ?? withheldAudioText(receipt),
      };
    }
    const receipt = await receiptForMarker(historyEntryImage(entry), callId);
    if (!receipt) return entry;
    if (receipt === "unrecoverable") return { type: "input_text", text: unrecoverableReceiptText };
    const dataUrl = await dataUrlForReceipt(receipt);
    if (dataUrl !== null) return { ...(entry as Record<string, unknown>), image: dataUrl };
    return {
      type: "input_text",
      text: expiredExcerptText(receipt) ?? withheldReceiptText(receipt),
    };
  };

  // Prefetch every image this history needs. The first receipt for an
  // artifact decides its cache entry, exactly as projection would. This
  // session's rows load in one query; only images it did not find (a fork's
  // inherited ones, or reaped ones) take the per-image lookup, sequentially.
  // Object reads then run concurrently.
  const firstReceiptByArtifact = new Map<string, RetainedArtifactMetadata>();
  const noteReceipt = (receipt: MarkerReceipt) => {
    if (!receipt || receipt === "unrecoverable") return;
    if (cache.has(receipt.artifactId) || firstReceiptByArtifact.has(receipt.artifactId)) return;
    firstReceiptByArtifact.set(receipt.artifactId, receipt);
  };
  for (const item of input.history) {
    const callId = historyCallId(item);
    const directReceipt = await receiptForMarker(item.output, callId);
    if (directReceipt) {
      noteReceipt(directReceipt);
      continue;
    }
    for (const entry of historyOutputEntries(item) ?? []) {
      if (isRetainedAudioEntry(entry)) {
        if (hearsAudio(entry)) noteReceipt(await receiptForMarker(historyEntryFile(entry), callId));
        continue;
      }
      noteReceipt(await receiptForMarker(historyEntryImage(entry), callId));
    }
  }
  const sessionRows =
    input.objectStorage && firstReceiptByArtifact.size > 0
      ? await getSessionRetainedScreenshotArtifacts(input.db, input.workspaceId, input.sessionId, [
          ...firstReceiptByArtifact.keys(),
        ])
      : new Map<string, RetainedScreenshotArtifact>();
  const reads: Array<{ receipt: RetainedArtifactMetadata; artifact: RetainedScreenshotArtifact }> =
    [];
  for (const receipt of firstReceiptByArtifact.values()) {
    const artifact = await retainedArtifactForReceipt(receipt, sessionRows.get(receipt.artifactId));
    if (artifact) reads.push({ receipt, artifact });
  }
  await forEachConcurrently(reads, RETAINED_SCREENSHOT_READ_CONCURRENCY, async (read) => {
    await dataUrlForArtifact(read.receipt, read.artifact);
  });

  const materialized: Array<Record<string, unknown>> = [];
  for (const item of input.history) {
    const callId = historyCallId(item);
    const directReceipt = await receiptForMarker(item.output, callId);
    if (directReceipt === "unrecoverable") {
      materialized.push({ ...item, output: unrecoverableReceiptText });
      continue;
    }
    if (directReceipt) {
      const dataUrl = await dataUrlForReceipt(directReceipt);
      materialized.push({
        ...item,
        output: dataUrl ?? withheldReceiptText(directReceipt),
      });
      continue;
    }
    const resultOutput =
      item.output && typeof item.output === "object" && !Array.isArray(item.output)
        ? (item.output as Record<string, unknown>)
        : null;
    const outputEntries = historyOutputEntries(item);
    if (!outputEntries) {
      materialized.push(item);
      continue;
    }
    let changed = false;
    const output: unknown[] = [];
    for (const entry of outputEntries) {
      const next = await materializeEntry(entry, callId);
      changed ||= next !== entry;
      output.push(next);
    }
    materialized.push(
      changed
        ? {
            ...item,
            output: resultOutput ? { ...resultOutput, content: output } : output,
          }
        : item,
    );
  }
  return materialized;
}

function reference(artifact: RetainedScreenshotArtifact): RetainedArtifactReference {
  if (!artifact.sessionId) {
    throw new Error(`Ready retained screenshot is detached: ${artifact.artifactId}`);
  }
  const kind = retainedSessionMediaKindFromObjectKey(artifact.file.objectKey);
  if (!kind) throw new Error(`Ready retained screenshot has unknown key: ${artifact.artifactId}`);
  if (kind === "recording_audio" || kind === "recording_frame") {
    const excerpt = retainedRecordingExcerptReferenceFromFile({
      ...artifact.file,
      sessionId: artifact.sessionId,
      kind,
      dimensions:
        kind === "recording_frame" && artifact.width !== null && artifact.height !== null
          ? { width: artifact.width, height: artifact.height }
          : null,
      expiresAt: artifact.retentionExpiresAt?.toISOString() ?? null,
    });
    if (!excerpt) {
      throw new Error(`Ready recording excerpt receipt is invalid: ${artifact.artifactId}`);
    }
    return excerpt;
  }
  if (artifact.width === null || artifact.height === null || !artifact.retentionExpiresAt) {
    throw new Error(`Ready retained screenshot lacks its metadata: ${artifact.artifactId}`);
  }
  const value = retainedScreenshotReferenceFromFile({
    ...artifact.file,
    sessionId: artifact.sessionId,
    width: artifact.width,
    height: artifact.height,
    expiresAt: artifact.retentionExpiresAt.toISOString(),
    kind,
  });
  if (!value)
    throw new Error(`Ready retained screenshot receipt is invalid: ${artifact.artifactId}`);
  return value;
}

function unavailable(
  artifactId: string,
  reason: RetainedOutputUnavailableReason,
): RetainedArtifactMetadata {
  return RetainedArtifactMetadataSchema.parse({
    available: false,
    artifactId,
    reason,
  });
}

function unavailableReasonForStatus(
  status: RetainedScreenshotArtifact["status"],
): RetainedOutputUnavailableReason {
  switch (status) {
    case "pending":
    case "reconciling":
      return "pending";
    case "cleanup_queued":
    case "cleanup_pending":
      return "failed";
    case "failed":
    case "expired":
    case "deleted":
      return status;
    case "ready":
      return "missing_storage";
  }
}

/**
 * Run `task` over `items` with at most `limit` in flight. After the first
 * failure no new task starts; the in-flight ones settle before it is thrown.
 */
async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  const state: { next: number; failure: { error: unknown } | null } = { next: 0, failure: null };
  const worker = async () => {
    while (state.failure === null && state.next < items.length) {
      const item = items[state.next++]!;
      try {
        await task(item);
      } catch (error) {
        state.failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (state.failure) throw state.failure.error;
}
