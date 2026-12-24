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
  knowledge_file_not_read_here:
    "The text of this file can't be read from this workspace, so nothing was saved. The original stays in Files.",
  knowledge_file_timeout:
    "This file could not be read in the time allowed, so nothing was saved. Asking for it again starts a new read.",
} as const;

export type KnowledgeFileRefusalCode = keyof typeof FILE_REFUSALS;

/** This file can't become a source, however often the same request is retried. */
export class KnowledgeFileRefusedError extends Error {
  constructor(
    readonly code: KnowledgeFileRefusalCode,
    options?: ErrorOptions,
  ) {
    super(FILE_REFUSALS[code], options);
    this.name = "KnowledgeFileRefusedError";
  }
}

const FILE_RETRIES = {
  knowledge_file_busy: "Other files are being read right now. Try again in a moment.",
  knowledge_file_interrupted: "Reading this file stopped unexpectedly. Try again.",
  knowledge_file_reading:
    "This file is still being read, and nothing is saved yet. Try again in a moment to save it.",
} as const;

export type KnowledgeFileRetryCode = keyof typeof FILE_RETRIES;

/** Nothing was kept and nothing is wrong with the file: the same request may pass later. */
export class KnowledgeFileRetryableError extends Error {
  constructor(
    readonly code: KnowledgeFileRetryCode,
    options?: ErrorOptions,
  ) {
    super(FILE_RETRIES[code], options);
    this.name = "KnowledgeFileRetryableError";
  }
}

export function knowledgeFileError(
  code: string,
): KnowledgeFileRefusedError | KnowledgeFileRetryableError {
  if (Object.hasOwn(FILE_REFUSALS, code))
    return new KnowledgeFileRefusedError(code as KnowledgeFileRefusalCode);
  return new KnowledgeFileRetryableError(
    Object.hasOwn(FILE_RETRIES, code)
      ? (code as KnowledgeFileRetryCode)
      : "knowledge_file_interrupted",
  );
}

/** The parser reports what it can't read only in its message; anything else may pass on a retry. */
export function parserRefusal(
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
