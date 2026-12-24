import type {
  CreateRecordingImageRequest,
  RecordingImage,
  RecordingImageContext,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSubjectRls } from "../database";
import { RecordingConflictError, RecordingForbiddenError, RecordingNotFoundError } from "./errors";
import { type RecordingActor, insertEvent, lockRecording } from "./rows";

// --- Images ------------------------------------------------------------------------------------
// Images pinned to a moment of a meeting (docs/recordings.md, "Images").

type ImageRow = typeof schema.recordingImages.$inferSelect;

/** A meeting image as the API shows it, before the API adds its short-lived link. */
export type RecordingImageRecord = Omit<RecordingImage, "url" | "urlExpiresAt"> & {
  objectKey: string;
};

function imageView(row: ImageRow): RecordingImageRecord {
  return {
    id: row.id,
    positionMilliseconds: row.positionMilliseconds,
    capturedAt: row.capturedAt.toISOString(),
    source: row.source,
    mimeType: row.mimeType as RecordingImage["mimeType"],
    byteLength: row.byteLength,
    width: row.width,
    height: row.height,
    context: (row.context as RecordingImageContext | null) ?? null,
    state: row.state,
    createdBy: row.createdBySubjectId,
    createdAt: row.createdAt.toISOString(),
    objectKey: row.objectKey,
  };
}

const IMAGE_EXTENSIONS: Record<RecordingImage["mimeType"], string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** Where an image's bytes are stored; the hash in the name keeps one id from naming two images. */
export function recordingImageObjectKey(input: {
  workspaceId: string;
  recordingId: string;
  imageId: string;
  sha256: string;
  mimeType: RecordingImage["mimeType"];
}): string {
  return `workspaces/${input.workspaceId}/recordings/${input.recordingId}/images/${input.imageId}-${input.sha256}.${IMAGE_EXTENSIONS[input.mimeType]}`;
}

export const RECORDING_IMAGES_PER_MEETING_MAX = 500;

/**
 * Reserve an image of a meeting, before its bytes are uploaded. The device
 * picks the image's id, so asking again returns the same image; asking with
 * other bytes for the same id is a conflict. Only the person who recorded the
 * meeting adds images, while it records or afterwards.
 */
export async function reserveRecordingImage(
  db: Database,
  input: RecordingActor & { recordingId: string; image: CreateRecordingImageRequest },
): Promise<RecordingImageRecord> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    if (recording.purpose !== "meeting") {
      throw new RecordingConflictError("Only meetings can hold images", "not_a_meeting");
    }
    const { image } = input;
    const [existing] = await tx
      .select()
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, image.imageId),
        ),
      );
    if (existing) {
      if (existing.sha256 !== image.sha256 || existing.byteLength !== image.byteLength) {
        throw new RecordingConflictError(
          "This image id is already used for other bytes",
          "image_changed",
        );
      }
      return imageView(existing);
    }
    const [{ count } = { count: 0 }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
        ),
      );
    if (count >= RECORDING_IMAGES_PER_MEETING_MAX) {
      throw new RecordingConflictError(
        `A meeting can hold at most ${RECORDING_IMAGES_PER_MEETING_MAX} images`,
        "too_many_images",
      );
    }
    const [row] = await tx
      .insert(schema.recordingImages)
      .values({
        accountId: recording.accountId,
        workspaceId: input.workspaceId,
        recordingId: input.recordingId,
        id: image.imageId,
        positionMilliseconds: image.positionMilliseconds,
        capturedAt: image.capturedAt ? new Date(image.capturedAt) : sql`clock_timestamp()`,
        source: image.source,
        mimeType: image.mimeType,
        byteLength: image.byteLength,
        sha256: image.sha256,
        width: image.width ?? null,
        height: image.height ?? null,
        context: image.context ?? null,
        objectKey: recordingImageObjectKey({
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          imageId: image.imageId,
          sha256: image.sha256,
          mimeType: image.mimeType,
        }),
        createdBySubjectId: input.subjectId,
      })
      .returning();
    return imageView(row!);
  });
}

/**
 * One image of a meeting, pending or uploaded; for confirming and deleting
 * it, so only for the person who recorded the meeting.
 */
export async function getRecordingImage(
  db: Database,
  input: RecordingActor & { recordingId: string; imageId: string },
): Promise<RecordingImageRecord> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [recording] = await tx
      .select({ ownerSubjectId: schema.recordings.ownerSubjectId, state: schema.recordings.state })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    if (!recording || recording.state === "deleting") throw new RecordingNotFoundError();
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const [row] = await tx
      .select()
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, input.imageId),
        ),
      );
    if (!row) throw new RecordingNotFoundError("Image not found");
    return imageView(row);
  });
}

async function imageCount(tx: Database, workspaceId: string, recordingId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.recordingImages)
    .where(
      and(
        eq(schema.recordingImages.workspaceId, workspaceId),
        eq(schema.recordingImages.recordingId, recordingId),
        eq(schema.recordingImages.state, "uploaded"),
      ),
    );
  return row?.count ?? 0;
}

/**
 * The image's bytes are stored (the API checked their size): it now shows
 * in the meeting. Confirming it again changes nothing.
 */
export async function markRecordingImageUploaded(
  db: Database,
  input: RecordingActor & { recordingId: string; imageId: string },
): Promise<RecordingImageRecord> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const [updated] = await tx
      .update(schema.recordingImages)
      .set({ state: "uploaded", uploadedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, input.imageId),
          eq(schema.recordingImages.state, "pending"),
        ),
      )
      .returning();
    if (updated) {
      await insertEvent(tx, recording, "recording.images.updated", {
        imageId: input.imageId,
        imageChange: "added",
        imageCount: await imageCount(tx, input.workspaceId, input.recordingId),
      });
      return imageView(updated);
    }
    const [row] = await tx
      .select()
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, input.imageId),
        ),
      );
    if (!row) throw new RecordingNotFoundError("Image not found");
    return imageView(row);
  });
}

/** A meeting's uploaded images, in the order they appear in the recording. */
export async function listRecordingImages(
  db: Database,
  input: RecordingActor & { recordingId: string },
): Promise<RecordingImageRecord[]> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [recording] = await tx
      .select({ state: schema.recordings.state })
      .from(schema.recordings)
      .where(
        and(
          eq(schema.recordings.workspaceId, input.workspaceId),
          eq(schema.recordings.id, input.recordingId),
        ),
      );
    if (!recording || recording.state === "deleting") throw new RecordingNotFoundError();
    const rows = await tx
      .select()
      .from(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.state, "uploaded"),
        ),
      )
      .orderBy(
        asc(schema.recordingImages.positionMilliseconds),
        asc(schema.recordingImages.capturedAt),
        asc(schema.recordingImages.id),
      );
    return rows.map(imageView);
  });
}

/**
 * Remove an image from its meeting, once the caller deleted its bytes
 * (getRecordingImage names them). False when there was no such image.
 */
export async function deleteRecordingImage(
  db: Database,
  input: RecordingActor & { recordingId: string; imageId: string },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const recording = await lockRecording(tx, input.workspaceId, input.recordingId);
    if (recording.ownerSubjectId !== input.subjectId) throw new RecordingForbiddenError();
    const [deleted] = await tx
      .delete(schema.recordingImages)
      .where(
        and(
          eq(schema.recordingImages.workspaceId, input.workspaceId),
          eq(schema.recordingImages.recordingId, input.recordingId),
          eq(schema.recordingImages.id, input.imageId),
        ),
      )
      .returning({ state: schema.recordingImages.state });
    if (!deleted) return false;
    if (deleted.state === "uploaded") {
      await insertEvent(tx, recording, "recording.images.updated", {
        imageId: input.imageId,
        imageChange: "removed",
        imageCount: await imageCount(tx, input.workspaceId, input.recordingId),
      });
    }
    return true;
  });
}
