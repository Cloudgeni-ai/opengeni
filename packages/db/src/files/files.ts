import {
  AppShotCapture,
  type FileAsset,
  type FileStatus,
  type FileUploadStatus,
} from "@opengeni/contracts";
import { and, desc, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";
import { fileReadableById } from "../file-read-authority";

export async function getFile(
  db: Database,
  workspaceId: string,
  fileId: string,
): Promise<FileAsset | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.files)
      .where(
        and(
          eq(schema.files.workspaceId, workspaceId),
          eq(schema.files.id, fileId),
          fileReadableById(),
        ),
      )
      .limit(1);
    return row ? mapFile(row) : null;
  });
}

export async function requireFile(
  db: Database,
  workspaceId: string,
  fileId: string,
): Promise<FileAsset> {
  const file = await getFile(db, workspaceId, fileId);
  if (!file) {
    throw new Error(`File not found: ${fileId}`);
  }
  return file;
}

export type FileVisibilityChangeResult =
  | { kind: "changed" | "unchanged"; file: FileAsset }
  | { kind: "not_found" }
  | { kind: "not_owner" }
  | { kind: "not_changeable" };

/** Session screenshots and spilled tool results expire with their sessions. */
export const UNSHAREABLE_FILE_OBJECT_KEY =
  /^workspaces\/[^/]+\/files\/[^/]+\/(retained|tool-results)\//u;

export type RetainedFileArtifact = {
  file: FileAsset;
  uploadStatus: FileUploadStatus | null;
  uploadExpiresAt: Date | null;
};

/**
 * RLS-scoped file lookup with just enough upload lifecycle truth to distinguish
 * pending, failed, and expired artifact references. The bytes and provider
 * location remain in the existing FileAsset/object-storage seam.
 */
export async function getRetainedFileArtifact(
  db: Database,
  workspaceId: string,
  fileId: string,
): Promise<RetainedFileArtifact | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        file: schema.files,
        uploadStatus: schema.fileUploads.status,
        uploadExpiresAt: schema.fileUploads.expiresAt,
      })
      .from(schema.files)
      .leftJoin(
        schema.fileUploads,
        and(
          eq(schema.fileUploads.workspaceId, schema.files.workspaceId),
          eq(schema.fileUploads.fileId, schema.files.id),
        ),
      )
      .where(
        and(
          eq(schema.files.workspaceId, workspaceId),
          eq(schema.files.id, fileId),
          fileReadableById(),
        ),
      )
      .orderBy(desc(schema.fileUploads.createdAt))
      .limit(1);
    if (!row) return null;
    return {
      file: mapFile(row.file),
      uploadStatus: row.uploadStatus as FileUploadStatus | null,
      uploadExpiresAt: row.uploadExpiresAt,
    };
  });
}

/** A stored file row as the public file contract reads it. */
export function fileAssetFromRow(row: typeof schema.files.$inferSelect): FileAsset {
  return mapFile(row);
}

export function mapFile(row: typeof schema.files.$inferSelect): FileAsset {
  return {
    scope: row.privateOwnerSubjectIds ? "personal" : "workspace",
    // Private files made before owners were recorded belong to their one private owner.
    ownerSubjectId:
      row.ownerSubjectId ??
      (row.privateOwnerSubjectIds?.length === 1 ? row.privateOwnerSubjectIds[0]! : null),
    // Only an Only me file works in other workspaces.
    ...(row.privateOwnerSubjectIds ? { reachWorkspaceIds: row.reachWorkspaceIds ?? null } : {}),
    id: row.id,
    workspaceId: row.workspaceId,
    status: row.status as FileStatus,
    filename: row.filename,
    safeFilename: row.safeFilename,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    bucket: row.bucket,
    objectKey: row.objectKey,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...appShotOfRow(row.appShot),
    ...pastedTextOfRow(row.pastedTextLines),
  };
}

/** A stored capture as the contract reads it; anything malformed is left out. */
function appShotOfRow(value: unknown): { appShot?: AppShotCapture } {
  if (value === null || value === undefined) return {};
  const parsed = AppShotCapture.safeParse(value);
  return parsed.success ? { appShot: parsed.data } : {};
}

/** A stored pasted text's line count as the contract reads it. */
export function pastedTextOfRow(lines: unknown): { pastedText?: { lines: number } } {
  return typeof lines === "number" && Number.isInteger(lines) && lines > 0
    ? { pastedText: { lines } }
    : {};
}
