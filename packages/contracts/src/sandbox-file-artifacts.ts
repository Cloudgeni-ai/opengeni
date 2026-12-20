import { defineSchema } from "./define-schema";
import { z } from "zod";

import { RetainedArtifactReferenceSchema } from "./retained-output";
import { WorkspaceArtifactVisibility } from "./artifacts";
import { FileAccess } from "./file-access";

/**
 * Largest publishable sandbox file: the largest object any supported storage
 * backend stores (an Azure block blob of 50,000 blocks of 4000 MiB). The
 * deployment's own backend may store less (5 TiB on S3 and GCS) and says so
 * when a file is larger. Files up to SANDBOX_FILE_ARTIFACT_INLINE_MAX_BYTES
 * are read through Channel-A; larger files are hashed and uploaded by the box
 * itself, in parts when the backend needs them.
 */
export const SANDBOX_FILE_ARTIFACT_MAX_BYTES = 4000 * 1024 ** 2 * 50_000;

/**
 * Channel-A returns one bounded binary-safe read. Keep inline publication
 * below that ceiling so an extra sentinel byte can distinguish an exact file
 * from a truncated prefix.
 */
export const SANDBOX_FILE_ARTIFACT_INLINE_MAX_BYTES = 25 * 1024 * 1024 - 1;

export const PublishSandboxFileArtifactRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      path: z.string().min(1).max(4_096),
      /**
       * Who can open the published file. Omitted: the chat's own audience
       * (Only me in an Only me chat, else the workspace).
       */
      visibility: WorkspaceArtifactVisibility.optional(),
    })
    .strict(),
);
export type PublishSandboxFileArtifactRequest = z.infer<typeof PublishSandboxFileArtifactRequest>;

/**
 * Closed model/UI receipt for one exact sandbox-file publication. Storage
 * locators and signed URLs never cross this boundary.
 */
export const SandboxFileArtifactReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("sandbox_file"),
      sandboxPath: z.string().min(1).max(4_096),
      filename: z.string().min(1).max(1_024),
      artifact: RetainedArtifactReferenceSchema,
      /** Who can open the file. Absent from receipts made before files had audiences. */
      access: FileAccess.optional(),
    })
    .strict()
    .superRefine((value, context) => {
      const pathSegments = value.sandboxPath.split("/");
      // This is a receipt, not read authority. The publisher resolves the path
      // against its provider root; receipts preserve that native path.
      const unc = value.sandboxPath.startsWith("//");
      const absolute = unc
        ? /^\/\/[^/]+\/[^/]+\/.+/u.test(value.sandboxPath) && !value.sandboxPath.startsWith("//?/")
        : value.sandboxPath.startsWith("/") || /^[A-Z]:\//u.test(value.sandboxPath);
      if (
        !absolute ||
        /[\\\u0000-\u001f\u007f]/u.test(value.sandboxPath) ||
        pathSegments.some(
          (segment, index) =>
            index >= (unc ? 2 : 1) && (!segment || segment === "." || segment === ".."),
        ) ||
        pathSegments.at(-1) !== value.filename
      ) {
        context.addIssue({
          code: "custom",
          path: ["sandboxPath"],
          message:
            "sandbox path must canonically identify the published filename at an absolute host path",
        });
      }
      if (value.artifact.kind !== "file" || value.artifact.retention.policy !== "workspace_file") {
        context.addIssue({
          code: "custom",
          path: ["artifact"],
          message: "sandbox files require a permanent workspace-file artifact",
        });
      }
      if (
        value.artifact.originalBytes < 1 ||
        value.artifact.originalBytes > SANDBOX_FILE_ARTIFACT_MAX_BYTES
      ) {
        context.addIssue({
          code: "custom",
          path: ["artifact", "originalBytes"],
          message: "sandbox file size is outside the publication byte limit",
        });
      }
    }),
);
export type SandboxFileArtifactReceipt = z.infer<typeof SandboxFileArtifactReceipt>;

/**
 * A large sandbox file still being read where it lives (`reading`: hashed,
 * before its upload starts) or uploading from there (`uploading`), returned
 * to callers that ask not to wait (respondAsync=true). Publishing the same
 * path again while it runs joins the same read or upload, never a second
 * one, until the receipt.
 */
export const SandboxFileArtifactUploadProgress = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      type: z.literal("sandbox_file_upload"),
      state: z.enum(["reading", "uploading"]),
      sandboxPath: z.string().min(1).max(4_096),
      filename: z.string().min(1).max(1_024),
      sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      transferredBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      retryAfterMs: z.number().int().min(0).max(60_000),
    })
    .strict(),
);
export type SandboxFileArtifactUploadProgress = z.infer<typeof SandboxFileArtifactUploadProgress>;

/** What sandbox_file_publish tells the model about a large file it is still
 * reading or uploading. Every clause holds in every case: calling again while
 * the job runs joins it; a job that ended without a result starts again. */
export function sandboxFilePublishProgressMessage(
  progress: Pick<SandboxFileArtifactUploadProgress, "state" | "sizeBytes" | "transferredBytes">,
): string {
  // The size is named only while it is known (a size of 0 is not yet known).
  const done = progress.sizeBytes
    ? `${progress.transferredBytes} of ${progress.sizeBytes} bytes so far`
    : `${progress.transferredBytes} bytes so far`;
  return progress.state === "reading"
    ? `The sandbox is still reading the file to checksum it before uploading (${done}). Call sandbox_file_publish again with the same path: while the read runs, that call joins it instead of starting another.`
    : `The file is still uploading from the sandbox (${done}). Call sandbox_file_publish again with the same path: while the upload runs, that call joins it instead of starting another.`;
}
