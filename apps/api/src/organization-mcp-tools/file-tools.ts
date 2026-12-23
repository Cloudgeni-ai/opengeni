import { createHash } from "node:crypto";
import type { OrganizationActionContext } from "../organization-mcp/caller";
import {
  type PutTarget,
  SAVE_RETRY_WINDOW_MS,
  action,
  failure,
  inWorkspace,
  putTarget,
  tool,
  uploadFailed,
  webOrigin,
} from "./call-context";
import { FILE_SAVE_INLINE_MAX_BYTES, FileSaveInput } from "./inputs";
import { json } from "../organization-mcp/results";

function fileUrl(context: OrganizationActionContext, workspaceId: string, id: string): string {
  return new URL(`/workspaces/${workspaceId}/artifacts/files/${id}`, webOrigin(context)).href;
}

const PUT_TIMEOUT_MS = 60_000;

/**
 * Send bytes to a storage URL Opengeni just prepared. Upload URLs are signed
 * for the public storage address; where the server can't reach it (some
 * self-hosted storage), the caller uploads the bytes itself instead.
 */
export async function putBytes(
  context: OrganizationActionContext,
  target: PutTarget,
  bytes: Uint8Array,
  contentType: string,
): Promise<{ ok: true } | { ok: false; status?: number }> {
  const headers = new Headers({ "content-type": contentType });
  for (const [name, value] of Object.entries(target.requiredHeaders ?? {}))
    headers.set(name, value);
  const timeout = AbortSignal.timeout(PUT_TIMEOUT_MS);
  try {
    const response = await fetch(target.putUrl, {
      method: "PUT",
      headers,
      body: bytes as Uint8Array<ArrayBuffer>,
      signal: context.signal ? AbortSignal.any([context.signal, timeout]) : timeout,
    });
    await response.body?.cancel();
    return response.ok ? { ok: true } : { ok: false, status: response.status };
  } catch {
    return { ok: false };
  }
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  csv: "text/csv",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  gif: "image/gif",
  html: "text/html",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  json: "application/json",
  md: "text/markdown",
  mp4: "video/mp4",
  pdf: "application/pdf",
  png: "image/png",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  svg: "image/svg+xml",
  txt: "text/plain",
  webp: "image/webp",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  zip: "application/zip",
};

function contentTypeFor(name: string): string {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  return CONTENT_TYPES[extension] ?? "application/octet-stream";
}

type SavedFile = { id?: string; filename?: string; sizeBytes?: number; access?: unknown };

function savedFile(
  context: OrganizationActionContext,
  workspaceId: string,
  file: SavedFile,
  replayed = false,
) {
  return {
    fileId: file.id,
    name: file.filename,
    sizeBytes: file.sizeBytes,
    ...(file.access ? { access: file.access } : {}),
    link: fileUrl(context, workspaceId, file.id ?? ""),
    replayed,
  };
}

export const fileSave = tool({
  name: "file_save",
  title: "Share a file",
  description:
    "Save a file you made (a report, image, document or data) in the workspace's files and get its link. Send it as content (text) or base64 up to 4 MB; for a larger file pass name and sizeBytes to get a putUrl, upload it there, then call again with uploadId. Visible only to you unless visibility is workspace. Saving the same name and content again within an hour returns the first file.",
  input: FileSaveInput,
  readOnly: false,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      if (args.uploadId) {
        const completed = await action(context, "completeFileUpload", {
          pathParameters: { workspaceId, uploadId: args.uploadId },
        });
        if (!completed.ok) return completed.result;
        const file = (completed.body as { file?: SavedFile }).file ?? {};
        return json(savedFile(context, workspaceId, file));
      }
      if (!args.name) return failure("Give the file a name, such as report.pdf.");
      if (args.content !== undefined && args.base64 !== undefined)
        return failure("Give content or base64, not both.");
      const contentType = args.contentType ?? contentTypeFor(args.name);
      const scope = args.visibility === "workspace" ? "workspace" : "personal";
      const inline = args.content ?? args.base64;
      if (inline === undefined) {
        if (!args.sizeBytes) return failure("Give content, base64, or sizeBytes for a large file.");
        const begun = await action(context, "beginFileUpload", {
          pathParameters: { workspaceId },
          body: { scope, filename: args.name, contentType, sizeBytes: args.sizeBytes },
        });
        if (!begun.ok) return begun.result;
        const upload = begun.body as Record<string, unknown>;
        return json({
          uploadId: upload.uploadId,
          putUrl: upload.putUrl,
          requiredHeaders: upload.requiredHeaders,
          expiresAt: upload.expiresAt,
          nextStep: `PUT the file's bytes to putUrl with requiredHeaders and content-type ${contentType}, then call file_save with this uploadId.`,
        });
      }
      const bytes =
        args.content !== undefined
          ? new TextEncoder().encode(args.content)
          : new Uint8Array(Buffer.from(args.base64 ?? "", "base64"));
      if (bytes.byteLength === 0) return failure("The file is empty.");
      if (bytes.byteLength > FILE_SAVE_INLINE_MAX_BYTES)
        return failure(
          "This file is over 4 MB: pass name and sizeBytes instead to get an upload URL.",
        );
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      // A retry within the hour finds the file the first try saved.
      const listed = await action(context, "listFiles", {
        pathParameters: { workspaceId },
        query: { scope, limit: 50 },
      });
      if (listed.ok) {
        const since = Date.now() - SAVE_RETRY_WINDOW_MS;
        const page = listed.body as { files?: unknown } | null;
        const files = (Array.isArray(page?.files) ? page.files : []) as Array<
          SavedFile & {
            sha256?: string | null;
            status?: string;
            createdAt?: string;
            ownerSubjectId?: string | null;
          }
        >;
        const owner = context.caller.kind === "person" ? context.caller.subjectId : null;
        const earlier = files.find(
          (file) =>
            owner !== null &&
            file.ownerSubjectId === owner &&
            file.filename === args.name &&
            file.sha256 === sha256 &&
            file.status === "ready" &&
            Date.parse(file.createdAt ?? "") >= since,
        );
        if (earlier) return json(savedFile(context, workspaceId, earlier, true));
      }
      const begun = await action(context, "beginFileUpload", {
        pathParameters: { workspaceId },
        // With its checksum, storage verifies the bytes and the file records it.
        body: { scope, filename: args.name, contentType, sizeBytes: bytes.byteLength, sha256 },
      });
      if (!begun.ok) return begun.result;
      const upload = begun.body as { uploadId?: unknown };
      const target = putTarget(begun.body);
      if (typeof upload.uploadId !== "string" || !target)
        return failure("Opengeni returned an unexpected answer; retry.");
      const sent = await putBytes(context, target, bytes, contentType);
      if (!sent.ok)
        return uploadFailed(
          "the file",
          sent.status,
          "upload it yourself: call file_save with name and sizeBytes, PUT the bytes, then call it with uploadId.",
        );
      const completed = await action(context, "completeFileUpload", {
        pathParameters: { workspaceId, uploadId: upload.uploadId },
      });
      if (!completed.ok) return completed.result;
      const file = (completed.body as { file?: SavedFile }).file ?? {};
      return json(savedFile(context, workspaceId, file));
    }),
});
