import type { ObjectStorage } from "./contract";
import {
  type CompleteObjectUploadArgs,
  type CreateObjectUploadArgs,
  ObjectTooLargeError,
  type ObjectUploadRecord,
  type SignedObjectUpload,
} from "./object-upload";

/** The largest object `storage` stores: its backend maximum, or one PUT for a
 * storage double that predates uploads in parts. */
export function objectStorageMaxObjectBytes(
  storage: Pick<ObjectStorage, "maxSinglePutSizeBytes" | "maxObjectSizeBytes">,
): number {
  return storage.maxObjectSizeBytes ?? storage.maxSinglePutSizeBytes;
}

/** Plan an upload through `storage.createUpload`, or one signed PUT for a
 * storage double without it. */
export async function createObjectUpload(
  storage: Pick<ObjectStorage, "createUpload" | "createPutUrl" | "maxSinglePutSizeBytes">,
  args: CreateObjectUploadArgs,
): Promise<SignedObjectUpload> {
  if (storage.createUpload) return await storage.createUpload(args);
  if (args.sizeBytes > storage.maxSinglePutSizeBytes) {
    throw new ObjectTooLargeError(
      args.sizeBytes,
      storage.maxSinglePutSizeBytes,
      "single_put_limit",
    );
  }
  const put = await storage.createPutUrl({
    key: args.key,
    contentType: args.contentType,
    ...(args.sha256 ? { sha256: args.sha256 } : {}),
    ...(args.verifySha256 ? { verifySha256: true } : {}),
    ...(args.expiresInSeconds === undefined ? {} : { expiresInSeconds: args.expiresInSeconds }),
    ...(args.audience ? { audience: args.audience } : {}),
  });
  return { kind: "single", ...put };
}

/** Complete an upload planned by {@link createObjectUpload}, from the plan
 * its row recorded: nothing to join for one PUT (or a row from before plans
 * were recorded), else the backend joins the parts. */
export async function completeObjectUpload(
  storage: Pick<ObjectStorage, "completeUpload">,
  args: Omit<CompleteObjectUploadArgs, "partUploadId"> & {
    upload: ObjectUploadRecord | null;
  },
): Promise<void> {
  if (args.upload?.kind !== "parts") return;
  const { upload, ...rest } = args;
  await storage.completeUpload?.({ ...rest, partUploadId: upload.partUploadId });
}

/** Discard the unfinished parts of an upload, when its plan has parts the
 * backend keeps. One PUT leaves nothing to discard but the object itself. */
export async function abortObjectUpload(
  storage: Pick<ObjectStorage, "abortUpload">,
  key: string,
  upload: ObjectUploadRecord | null,
): Promise<void> {
  if (upload?.kind !== "parts") return;
  await storage.abortUpload?.(key, upload.partUploadId);
}
