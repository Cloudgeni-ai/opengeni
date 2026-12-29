import {
  CALL_RECORDING_FRAMES_TRACK,
  CompleteRecordingChunksRequest,
  CreateRecordingImageRequest,
  CreateRecordingUploadsRequest,
  FinalizeRecordingRequest,
  RECORDING_UPLOAD_BATCH_MAX,
  type Recording,
  RecordingCapturePurpose,
  type RecordingChunkUpload,
  type RecordingImage,
  callRecordingFrameProblem,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  type RecordingImageRecord,
  beginRecordingAudioExpiry,
  completeRecordingAudioExpiry,
  deleteRecordingImage,
  finalizeRecording,
  getRecording,
  getRecordingImage,
  listRecordingChunks,
  listRecordingImages,
  markRecordingChunksUploaded,
  markRecordingImageUploaded,
  recordAuditEvent,
  recordingNameHints,
  reserveRecordingChunks,
  reserveRecordingImage,
} from "@opengeni/db";
import {
  recordRecordingTiming,
  recordingTimingContext,
  startRecordingTiming,
} from "@opengeni/observability";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { ApiHttpError } from "../../http/api-error";
import { parseRequestJson } from "../../http/request-body";
import { userContentSignedGetUrlOptions } from "../../http/user-content";
import { meetingCalendarTitle } from "../../meeting-calendar-title";
import { aiProcessingConsentRefusal } from "../ai-processing-consent";
import type { RecordingChoices } from "./model-choices";
import {
  PLAYBACK_URL_SECONDS,
  base,
  guard,
  notFound,
  recordingIdParam,
  shownHere,
  storedTranscription,
} from "./requests";
import type { RecordingRouteContext } from "./route-context";

const UPLOAD_URL_SECONDS = 15 * 60;

/** How many of a meeting's audio objects are deleted at once when its owner deletes the audio. */
const AUDIO_DELETE_CONCURRENCY = 16;

const putTimingsSchema = z.object({
  purpose: RecordingCapturePurpose,
  puts: z
    .array(
      z.tuple([
        z.number().int().nonnegative(),
        z
          .number()
          .min(0)
          .max(7 * 24 * 60 * 60 * 1_000),
      ]),
    )
    .max(RECORDING_UPLOAD_BATCH_MAX),
});

function readPutTimings(query: string | undefined) {
  if (!query || query.length > 4_096) return undefined;
  try {
    return putTimingsSchema.safeParse(JSON.parse(query)).data;
  } catch {
    // Advisory data: malformed observations never change upload acceptance.
    return undefined;
  }
}

/** The billing code a credit refusal carries (insufficient_credits, allowance_exhausted, ...). */
function refusalCode(refused: ApiHttpError): string {
  const code = refused.details?.code;
  return typeof code === "string" && code ? code : refused.code;
}

function imageIdParam(c: Context): string {
  const imageId = c.req.param("imageId") ?? "";
  if (!z.string().uuid().safeParse(imageId).success) throw notFound("Image not found");
  return imageId;
}

export function registerRecordingUploadRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
  choices: RecordingChoices,
): void {
  const { db, observability } = deps;
  const { count, registry, ownerCalendar, actorFor, storage, liveChargedInCredits } = helpers;
  const { versionChoice, startTranscript, startSpeakerScan } = choices;
  /**
   * A meeting no person or calendar event named by its start is named once
   * it ends, after the owner's calendar event at least half of it fell in
   * (docs/recordings.md, "Names"): so a call that ended before the next
   * meeting began keeps its own name, and a meeting joined a few minutes
   * early gets its event's. Never fails: null leaves the name as it is.
   */
  const calendarTitleAtEnd = async (
    actor: { workspaceId: string; subjectId: string },
    recording: Recording,
    endedAt: Date,
  ): Promise<string | null> => {
    if (
      recording.purpose !== "meeting" ||
      recording.ownerSubjectId !== actor.subjectId ||
      (recording.titleSource !== "app" && recording.titleSource !== "default")
    ) {
      return null;
    }
    const hints = await recordingNameHints(db, {
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      recordingId: recording.id,
    });
    // Created by an earlier release, which kept no hints: what it was
    // started for is unknown. Started for an event: that one named it, or
    // (a private one) nothing does.
    if (!hints || hints.calendarEvent) return null;
    const callApp = hints.callApp;
    return await meetingCalendarTitle(ownerCalendar(actor), {
      subjectId: actor.subjectId,
      at: new Date(recording.startedAt),
      until: endedAt,
      ...(callApp ? { callApp } : {}),
    }).catch(() => null);
  };

  /**
   * Delete a meeting's stored audio now and keep its transcripts, speakers,
   * notes and images: the same deletion as the workspace's audio retention,
   * for one meeting. Only the person who recorded it can. Repeating it
   * returns the meeting unchanged; after a failure part way, repeating it
   * finishes the deletion.
   */
  app.delete(`${base}/:recordingId/audio`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const objects = storage();
    const keys = await guard(() =>
      beginRecordingAudioExpiry(db, { ...actor, recordingId, requested: true }),
    );
    // Only this meeting's own objects, as the retention sweep deletes them.
    const prefix = `workspaces/${actor.workspaceId}/recordings/${recordingId}/`;
    const owned = (keys ?? []).filter((key) => key.startsWith(prefix));
    for (let start = 0; start < owned.length; start += AUDIO_DELETE_CONCURRENCY) {
      await Promise.all(
        owned
          .slice(start, start + AUDIO_DELETE_CONCURRENCY)
          .map((key) => objects.deleteObject(key)),
      );
    }
    await completeRecordingAudioExpiry(db, { ...actor, recordingId });
    return c.json(shownHere(await guard(() => getRecording(db, { ...actor, recordingId })), actor));
  });

  app.post(`${base}/:recordingId/uploads`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CreateRecordingUploadsRequest);
    const objects = storage();
    const recording = await guard(() => getRecording(db, { ...actor, recordingId }));
    const track = recording.tracks.find((item) => item.trackNumber === body.trackNumber);
    const rows = await guard(() =>
      reserveRecordingChunks(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        chunks: body.chunks,
      }),
    );
    const uploads: RecordingChunkUpload[] = await Promise.all(
      rows.map(async (row) => {
        if (row.state === "uploaded") {
          return {
            chunkNumber: row.chunkNumber,
            uploaded: true,
            url: null,
            method: "PUT" as const,
            headers: {},
            expiresAt: null,
          };
        }
        const put = await objects.createPutUrl({
          key: row.objectKey,
          contentType: track?.mimeType.split(";")[0]!.trim() ?? "application/octet-stream",
          sha256: row.sha256,
          expiresInSeconds: UPLOAD_URL_SECONDS,
          audience: "public",
        });
        return {
          chunkNumber: row.chunkNumber,
          uploaded: false,
          url: put.url,
          method: "PUT" as const,
          headers: put.requiredHeaders,
          expiresAt: put.expiresAt.toISOString(),
        };
      }),
    );
    const issued = uploads.filter((upload) => upload.url !== null);
    if (issued.length > 0) {
      // Signed URLs are bearer capabilities: record the issuance (never the URL or key).
      await recordAuditEvent(db, {
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
        action: "recording.signed_upload.issued",
        targetType: "recording",
        targetId: recordingId,
        metadata: {
          recordingId,
          trackNumber: body.trackNumber,
          chunkNumbers: issued.map((upload) => upload.chunkNumber),
          expiresAt: issued[0]!.expiresAt,
          // Why this device's earlier uploads to storage failed, as it saw them.
          ...(body.lastStorageFailure ? { lastStorageFailure: body.lastStorageFailure } : {}),
        },
      });
    }
    return c.json({ uploads });
  });

  app.post(`${base}/:recordingId/chunks/complete`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CompleteRecordingChunksRequest);
    const objects = storage();
    const rows = await guard(() =>
      listRecordingChunks(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        chunkNumbers: body.chunkNumbers,
      }),
    );
    const missing: number[] = [];
    const refused: number[] = [];
    const present: number[] = [];
    let newlyStoredBytes = 0;
    // A call's frames are checked before they count: a complete JPEG, small
    // enough, and no larger than 720p's long side. A call's chunk the server
    // will never take (such a frame, or stored bytes of the wrong size) is
    // deleted and refused, so its client gives it up instead of sending it
    // again. Other recordings keep reporting a wrong size as missing.
    let purpose: string | undefined;
    const isCall = async () =>
      (purpose ??= (await guard(() => getRecording(db, { ...actor, recordingId }))).purpose) ===
      "call";
    const callFrames = body.trackNumber === CALL_RECORDING_FRAMES_TRACK && (await isCall());
    for (const chunkNumber of new Set(body.chunkNumbers)) {
      const row = rows.find((item) => item.chunkNumber === chunkNumber);
      if (!row) {
        missing.push(chunkNumber);
        continue;
      }
      if (row.state === "uploaded") {
        present.push(chunkNumber);
        continue;
      }
      if (callFrames) {
        const stored = await objects.getObjectBytes(row.objectKey);
        if (!stored) missing.push(chunkNumber);
        else if (
          stored.bytes.byteLength === row.byteLength &&
          callRecordingFrameProblem(stored.bytes) === null
        ) {
          present.push(chunkNumber);
          newlyStoredBytes += row.byteLength;
        } else {
          await objects.deleteObject(row.objectKey).catch(() => undefined);
          refused.push(chunkNumber);
        }
        continue;
      }
      const size = await storedSize(objects, row.objectKey);
      if (size === row.byteLength) {
        present.push(chunkNumber);
        newlyStoredBytes += row.byteLength;
      } else if (size !== null && (await isCall())) {
        await objects.deleteObject(row.objectKey).catch(() => undefined);
        refused.push(chunkNumber);
      } else missing.push(chunkNumber);
    }
    const updated = await guard(() =>
      markRecordingChunksUploaded(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        chunkNumbers: present,
      }),
    );
    const timing = observability ? readPutTimings(c.req.query("putTimings")) : undefined;
    if (timing) {
      const context = recordingTimingContext(recordingId, timing.purpose);
      const durations = new Map(timing.puts);
      for (const row of updated) {
        const duration = durations.get(row.chunkNumber);
        if (row.state !== "uploaded" || duration === undefined) continue;
        recordRecordingTiming(observability, context, "chunk_put", duration, {
          recordingTimingSource: "client",
          chunkNumber: row.chunkNumber,
          trackNumber: body.trackNumber,
          audioBytes: row.byteLength,
        });
      }
    }
    // About every half minute of a meeting's audio, make sure its speakers
    // are being told apart while it records (starting it again is a no-op).
    if (deps.workflowClient.startRecordingSpeakerScan && present.some((n) => n % 30 === 0)) {
      await startSpeakerScan(actor, recordingId);
    }
    if (newlyStoredBytes > 0) {
      count(
        "opengeni_recording_stored_bytes_total",
        "Bytes of recording audio written to object storage, by kind.",
        { kind: "chunks" },
        newlyStoredBytes,
      );
    }
    return c.json({
      uploaded: updated.filter((row) => row.state === "uploaded").map((row) => row.chunkNumber),
      missing: missing.sort((left, right) => left - right),
      refused: refused.sort((left, right) => left - right),
    });
  });

  app.post(`${base}/:recordingId/finalize`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, FinalizeRecordingRequest);
    const current = await guard(() => getRecording(db, { ...actor, recordingId }));
    if (current.purpose === "call") {
      // A call recording is never transcribed: it ends with its call and is
      // deleted a day later.
      throw new ApiHttpError(409, {
        code: "conflict",
        message: "A call recording needs no finalize.",
        retryable: false,
        details: { code: "call_recording" },
      });
    }
    const end = startRecordingTiming(
      observability,
      recordingTimingContext(
        recordingId,
        current.purpose === "dictation" ? "dictation" : "meeting",
      ),
      "finalize",
    );
    let finalized = false;
    try {
      // With the recorder's end, its calendar is read while the transcript
      // is chosen, and the name is saved as capture ends, so the transcript
      // and notes never start under an earlier one. Not for a retry, which
      // names nothing, nor without the recorder's end. It never fails the
      // finalize.
      const named =
        body.endedAt && current.state === "capturing"
          ? calendarTitleAtEnd(actor, current, new Date(body.endedAt)).catch(() => null)
          : null;
      // Finish saving captured audio even when we cannot process it. Do not
      // select a provider or bill for a transcription the person hasn't allowed.
      const consentRefusal = await aiProcessingConsentRefusal(c, deps);
      const { refused, ...transcription } = consentRefusal
        ? {
            providerId: current.transcription.providerId ?? "not_selected",
            model: current.transcription.model ?? "not_selected",
            options: storedTranscription(current.transcription),
            refused: consentRefusal,
          }
        : await versionChoice(actor, current, current.transcription);
      const calendarTitle = (await named) ?? undefined;
      const result = await guard(() =>
        finalizeRecording(db, {
          ...actor,
          recordingId,
          endedAt: body.endedAt ? new Date(body.endedAt) : undefined,
          tracks: body.tracks,
          transcription,
          versionId: crypto.randomUUID(),
          transcriptRefusedCode: refused ? refusalCode(refused) : undefined,
          calendarTitle,
        }),
      );
      // Finalizing again restarts a lost start; a running workflow is left alone.
      if (
        !consentRefusal &&
        (result.version.state === "queued" || result.version.state === "processing")
      ) {
        await startTranscript(actor.accountId, result.recording, result.version.id);
      }
      // A live charge whose debit failed is paid now rather than on the
      // workspace's next voice use. Best effort: the recording is finalized.
      const billing = deps.transcription?.billing;
      if (
        billing?.reconcile &&
        result.recording.tracks.some(
          (track) =>
            track.live &&
            liveChargedInCredits(registry.get(track.live.providerId), actor.accountId),
        )
      ) {
        await billing
          .reconcile({ accountId: actor.accountId, workspaceId: actor.workspaceId })
          .catch((error: unknown) => {
            observability?.error("live transcript debits weren't reconciled at finalize", {
              workspaceId: actor.workspaceId,
              recordingId,
              error: error instanceof Error ? error.message.slice(0, 500) : String(error),
            });
          });
      }
      finalized = true;
      return c.json({ recording: result.recording, transcript: result.version });
    } finally {
      end(finalized ? "complete" : "failed");
    }
  });
}

export function registerRecordingImageRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
): void {
  const { db } = deps;
  const { count, actorFor, storage } = helpers;
  /** A short-lived link to an image's bytes, for showing it. */
  async function imageWithLink(image: RecordingImageRecord): Promise<RecordingImage> {
    const { objectKey, ...view } = image;
    if (image.state !== "uploaded") return { ...view, url: null, urlExpiresAt: null };
    const link = await storage().createGetUrl({
      key: objectKey,
      expiresInSeconds: PLAYBACK_URL_SECONDS,
      audience: "public",
      ...userContentSignedGetUrlOptions(image.mimeType),
    });
    return { ...view, url: link.url, urlExpiresAt: link.expiresAt.toISOString() };
  }

  /**
   * Add an image to a meeting: reserve it and get a presigned URL to PUT its
   * bytes to. Asking again with the same `imageId` returns the same image.
   */
  app.post(`${base}/:recordingId/images`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CreateRecordingImageRequest);
    const objects = storage();
    const image = await guard(() =>
      reserveRecordingImage(db, { ...actor, recordingId, image: body }),
    );
    if (image.state === "uploaded") {
      return c.json({
        image: await imageWithLink(image),
        upload: { uploaded: true, url: null, method: "PUT" as const, headers: {}, expiresAt: null },
      });
    }
    const put = await objects.createPutUrl({
      key: image.objectKey,
      contentType: image.mimeType,
      sha256: body.sha256,
      expiresInSeconds: UPLOAD_URL_SECONDS,
      audience: "public",
    });
    // Signed URLs are bearer capabilities: record the issuance (never the URL or key).
    await recordAuditEvent(db, {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      action: "recording.signed_image_upload.issued",
      targetType: "recording",
      targetId: recordingId,
      metadata: { recordingId, imageId: image.id, expiresAt: put.expiresAt.toISOString() },
    });
    return c.json({
      image: await imageWithLink(image),
      upload: {
        uploaded: false,
        url: put.url,
        method: "PUT" as const,
        headers: put.requiredHeaders,
        expiresAt: put.expiresAt.toISOString(),
      },
    });
  });

  /** The image's bytes were PUT: check they are stored, then show it in the meeting. */
  app.post(`${base}/:recordingId/images/:imageId/complete`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const imageId = imageIdParam(c);
    const image = await guard(() => getRecordingImage(db, { ...actor, recordingId, imageId }));
    if (image.state !== "uploaded") {
      const size = await settledStoredSize(storage(), image.objectKey);
      if (size !== image.byteLength) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "The image's bytes are not stored yet. Upload them again.",
          retryable: true,
          details: { code: "image_not_uploaded" },
        });
      }
    }
    const uploaded = await guard(() =>
      markRecordingImageUploaded(db, { ...actor, recordingId, imageId }),
    );
    if (image.state !== "uploaded") {
      count(
        "opengeni_recording_stored_bytes_total",
        "Bytes of recording audio written to object storage, by kind.",
        { kind: "images" },
        image.byteLength,
      );
    }
    return c.json({ image: await imageWithLink(uploaded) });
  });

  /** A meeting's images, in the order they appear in the recording, with short-lived links. */
  app.get(`${base}/:recordingId/images`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const recordingId = recordingIdParam(c);
    const images = await guard(() => listRecordingImages(db, { ...actor, recordingId }));
    const shown = await Promise.all(images.map(imageWithLink));
    if (shown.length > 0) {
      await recordAuditEvent(db, {
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
        action: "recording.signed_images.issued",
        targetType: "recording",
        targetId: recordingId,
        metadata: { recordingId, imageCount: shown.length, expiresAt: shown[0]!.urlExpiresAt },
      });
    }
    return c.json({ images: shown });
  });

  /** Remove an image from its meeting, and its bytes from storage. */
  app.delete(`${base}/:recordingId/images/:imageId`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const imageId = imageIdParam(c);
    const image = await guard(() => getRecordingImage(db, { ...actor, recordingId, imageId }));
    // The bytes first: a failure leaves the image in place to delete again,
    // never a stored picture nothing names.
    await storage().deleteObject(image.objectKey);
    const deleted = await guard(() => deleteRecordingImage(db, { ...actor, recordingId, imageId }));
    if (!deleted) throw notFound("Image not found");
    return c.body(null, 204);
  });
}

async function storedSize(
  objects: NonNullable<ApiRouteDeps["objectStorage"]>,
  key: string,
): Promise<number | null> {
  if (objects.headObject) {
    const head = await objects.headObject(key);
    return head?.ContentLength ?? null;
  }
  const stored = await objects.getObjectBytes(key);
  return stored ? stored.bytes.byteLength : null;
}

/**
 * Waits this long between looks for an object the client has just written.
 * Replicated storage may acknowledge a PUT before every replica can read it
 * back, so "not found" straight after an upload is usually only late.
 */
const JUST_WRITTEN_RECHECK_MILLISECONDS = [150, 350, 700, 1_000] as const;

/**
 * The stored size of an object the client says it has just written, looking
 * again for about two seconds while storage reports it missing. A stored
 * object of the wrong size is answered at once.
 */
async function settledStoredSize(
  objects: NonNullable<ApiRouteDeps["objectStorage"]>,
  key: string,
): Promise<number | null> {
  let size = await storedSize(objects, key);
  for (const wait of JUST_WRITTEN_RECHECK_MILLISECONDS) {
    if (size !== null) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    size = await storedSize(objects, key);
  }
  return size;
}
