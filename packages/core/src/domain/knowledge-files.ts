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
  knowledge_file_too_large:
    "This file is too large or complex to read. Split it into smaller files and upload them.",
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

const FILE_RETRIES = {
  knowledge_file_busy: "Other files are being read right now. Try again in a moment.",
  knowledge_file_interrupted: "Reading this file stopped unexpectedly. Try again.",
} as const;

/** Nothing was kept and nothing is wrong with the file: the same request may pass later. */
export class KnowledgeFileRetryableError extends Error {
  constructor(
    readonly code: keyof typeof FILE_RETRIES,
    options?: ErrorOptions,
  ) {
    super(FILE_RETRIES[code], options);
    this.name = "KnowledgeFileRetryableError";
  }
}

/** The parser reports what it can't read only in its message; anything else may pass on a retry. */
function parserRefusal(
  error: unknown,
): KnowledgeFileRefusedError | KnowledgeFileRetryableError | null {
  const message = error instanceof Error ? error.message : "";
  if (message === FILE_RETRIES.knowledge_file_busy)
    return new KnowledgeFileRetryableError("knowledge_file_busy", { cause: error });
  if (message === FILE_RETRIES.knowledge_file_interrupted)
    return new KnowledgeFileRetryableError("knowledge_file_interrupted", { cause: error });
  if (message.startsWith("Parsed document is empty"))
    return new KnowledgeFileRefusedError("knowledge_file_no_text", { cause: error });
  if (message === "PDF error: password required")
    return new KnowledgeFileRefusedError("knowledge_file_password", { cause: error });
  if (message.startsWith("This file is too large or complex to read"))
    return new KnowledgeFileRefusedError("knowledge_file_too_large", { cause: error });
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
  const { file } = inspected;
  const { objectStorage } = deps;
  if (!objectStorage) throw new Error("File storage is unavailable");
  // A screenshot/diagram can support a visual finding without containing text.
  // Keep its exact original; OCR is neither required evidence nor the finding.
  const parser =
    purpose === "evidence" && file.contentType.startsWith("image/")
      ? null
      : deps.getDocumentServices().parser;
  const read = async () => {
    const object = await retryWhileMissing(() => objectStorage.getObjectBytes(file.objectKey));
    if (!object) throw new KnowledgeFileRefusedError("knowledge_file_missing");
    const sourceVersion = createHash("sha256").update(object.bytes).digest("hex");
    if (
      object.bytes.byteLength !== file.sizeBytes ||
      (file.sha256 && file.sha256.toLowerCase() !== sourceVersion)
    ) {
      throw new KnowledgeFileRefusedError("knowledge_file_changed");
    }
    return { sourceVersion, text: parser ? (await parser.parse(object.bytes, file)).text : "" };
  };
  // The file is downloaded only once the parser has a place for it.
  const { sourceVersion, text } = await (parser?.turn?.(file, {}, read) ?? read()).catch(
    (error: unknown) => {
      throw parserRefusal(error) ?? error;
    },
  );
  if (parser && !text.trim()) throw new KnowledgeFileRefusedError("knowledge_file_no_text");
  return completeKnowledgeFilePreparation(deps.db, context, {
    fileId,
    title: file.filename,
    sourceVersion,
    content: text,
    purpose,
  });
}
