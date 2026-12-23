import { createHash } from "node:crypto";
import {
  completeKnowledgeFilePreparation,
  inspectKnowledgeFilePreparation,
  type KnowledgeContext,
} from "@opengeni/db";
import { retryWhileMissing } from "@opengeni/storage";
import type { ApiRouteDeps } from "../dependencies";

const FILE_REFUSALS = {
  knowledge_file_missing: "The original file is no longer stored. Upload it again to keep it.",
  knowledge_file_changed:
    "The stored file no longer matches the one that was uploaded. Upload it again to keep it.",
  knowledge_file_no_text:
    "No text could be read from this file, so there is nothing to keep in Knowledge. The original stays in Files.",
  knowledge_file_password:
    "This file is protected with a password, so its text can't be read. Upload a copy without a password to keep it.",
  knowledge_file_unreadable:
    "Text can't be read from this type of file, or the file is damaged. The original stays in Files.",
} as const;

/** This file can't become a source, however often the same request is retried. */
export class KnowledgeFileRefusedError extends Error {
  constructor(
    readonly code: keyof typeof FILE_REFUSALS,
    options?: ErrorOptions,
  ) {
    super(FILE_REFUSALS[code], options);
    this.name = "KnowledgeFileRefusedError";
  }
}

/** The parser reports what it can't read only in its message; anything else may pass on a retry. */
function parserRefusal(error: unknown): KnowledgeFileRefusedError | null {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Parsed document is empty"))
    return new KnowledgeFileRefusedError("knowledge_file_no_text", { cause: error });
  if (message === "PDF error: password required")
    return new KnowledgeFileRefusedError("knowledge_file_password", { cause: error });
  if (
    /unsupported file format|invalid PDF format|LibreOffice is not installed|^image error:/u.test(
      message,
    )
  )
    return new KnowledgeFileRefusedError("knowledge_file_unreadable", { cause: error });
  return null;
}

/** Existing original -> one source revision, through the ordinary task policy. */
export async function prepareKnowledgeFile(
  deps: Pick<ApiRouteDeps, "db" | "objectStorage" | "getDocumentServices">,
  context: KnowledgeContext,
  fileId: string,
  purpose: "evidence" | "reference" = "evidence",
) {
  const inspected = await inspectKnowledgeFilePreparation(deps.db, context, fileId);
  if (inspected.status !== "prepare") return inspected;
  if (!deps.objectStorage) throw new Error("File storage is unavailable");
  const object = await retryWhileMissing(() =>
    deps.objectStorage!.getObjectBytes(inspected.file.objectKey),
  );
  if (!object) throw new KnowledgeFileRefusedError("knowledge_file_missing");
  const sourceVersion = createHash("sha256").update(object.bytes).digest("hex");
  if (
    object.bytes.byteLength !== inspected.file.sizeBytes ||
    (inspected.file.sha256 && inspected.file.sha256.toLowerCase() !== sourceVersion)
  ) {
    throw new KnowledgeFileRefusedError("knowledge_file_changed");
  }
  // A screenshot/diagram can support a visual finding without containing text.
  // Keep its exact original; OCR is neither required evidence nor the finding.
  const originalOnly = purpose === "evidence" && inspected.file.contentType.startsWith("image/");
  const parsed = originalOnly
    ? { text: "" }
    : await deps
        .getDocumentServices()
        .parser.parse(object.bytes, inspected.file)
        .catch((error: unknown) => {
          throw parserRefusal(error) ?? error;
        });
  if (!originalOnly && !parsed.text.trim())
    throw new KnowledgeFileRefusedError("knowledge_file_no_text");
  return completeKnowledgeFilePreparation(deps.db, context, {
    fileId,
    title: inspected.file.filename,
    sourceVersion,
    content: parsed.text,
    purpose,
  });
}
