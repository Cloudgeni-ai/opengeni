import type { ObjectStorageSettings } from "@opengeni/config";
import { createAzureBlobObjectStorage } from "./azure-blob";
import type { ObjectStorage } from "./contract";
import { createGcsObjectStorage } from "./gcs";
import { type ObjectStorageOptions, resolveMultipartOptions } from "./multipart";
import { createS3CompatibleObjectStorage } from "./s3";

export * from "./bounded-object-read";
export * from "./bounded-object-write";
export * from "./object-storage-bounded";
export * from "./retry-while-missing";
export * from "./compressed-json-lines";
export * from "./object-upload";
export * from "./object-storage-failure";
export { ObjectBodyIncompleteError } from "./object-body-incomplete";
export {
  uploadWorkspaceArchiveSpool,
  downloadWorkspaceArchiveSpool,
  verifyStoredWorkspaceArchiveObject,
  WorkspaceArchiveStorageError,
} from "./workspace-archive-spool";
export type {
  DownloadWorkspaceArchiveSpoolOptions,
  UploadWorkspaceArchiveSpoolOptions,
  VerifiedWorkspaceArchiveObject,
  VerifyStoredWorkspaceArchiveOptions,
  WorkspaceArchiveTemporaryDirectory,
  WorkspaceArchiveSpool,
} from "./workspace-archive-spool";
export * from "./contract";
export type { ObjectStorageOptions } from "./multipart";
export { bytesToDataUrl } from "./object-values";
export { prepareObjectStorageProvider } from "./provider-sdks";
export * from "./uploads";

export function createObjectStorage(
  settings: ObjectStorageSettings,
  options: ObjectStorageOptions = {},
): ObjectStorage | null {
  const multipart = resolveMultipartOptions(options);
  if (settings.objectStorageBackend === "azure-blob") {
    return createAzureBlobObjectStorage(settings, multipart);
  }
  if (settings.objectStorageBackend === "gcs") {
    return createGcsObjectStorage(settings);
  }
  return createS3CompatibleObjectStorage(settings, multipart);
}
