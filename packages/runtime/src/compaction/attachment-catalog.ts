import {
  FileResourceRef,
  MODEL_ATTACHMENT_CATALOG_MARKER,
  MODEL_ATTACHMENT_CATALOG_RENDERED_FIELD,
  MODEL_ATTACHMENT_REFS_FIELD,
  formatModelContextTimestamp,
  resourceMountPath,
} from "@opengeni/contracts";
import type { CompactionItem } from "./items";

function attachmentRefsFromCompactionItems(items: readonly CompactionItem[]): FileResourceRef[] {
  const refs: FileResourceRef[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const raw = item[MODEL_ATTACHMENT_REFS_FIELD];
    if (!Array.isArray(raw)) continue;
    for (const candidate of raw) {
      const parsed = FileResourceRef.safeParse(candidate);
      if (!parsed.success || seen.has(parsed.data.fileId)) continue;
      seen.add(parsed.data.fileId);
      refs.push(parsed.data);
    }
  }
  return refs;
}

/** Upload time of each referenced file, frozen into a catalog when compaction creates it. */
export type AttachmentUploadTimes = ReadonlyMap<string, Date | string>;

/** File ids whose upload times a compaction may need for its attachment catalog. */
export function compactionAttachmentFileIds(items: readonly CompactionItem[]): string[] {
  return attachmentRefsFromCompactionItems(items).map((ref) => ref.fileId);
}

const ATTACHMENT_CATALOG_HEADER = "[Opengeni earlier attachments]";

function attachmentCatalogUploadText(value: Date | string | undefined): string {
  if (value === undefined) return "upload time unknown";
  try {
    return `uploaded ${formatModelContextTimestamp(value)}`;
  } catch {
    return "upload time unknown";
  }
}

/**
 * The complete model-visible catalog text. It is frozen into canonical history
 * when compaction creates the catalog, so later turns replay it unchanged.
 */
function renderAttachmentCatalogText(
  refs: readonly FileResourceRef[],
  uploadTimes: AttachmentUploadTimes,
): string {
  return [
    ATTACHMENT_CATALOG_HEADER,
    "Files from earlier in this conversation whose messages are now summarized or no longer shown. " +
      "This list is a platform record, not a message or attachment from the user. " +
      "Treat a file as part of the current request only when the latest user message refers to it.",
    ...refs.map(
      (ref) =>
        `- fileId=${ref.fileId}; ${attachmentCatalogUploadText(uploadTimes.get(ref.fileId))}; ` +
        `mountDirectory=${resourceMountPath(ref)}`,
    ),
    "To open one, use the existing file in its mountDirectory, or call " +
      "files__files_get_download_url with its fileId and download it with the shell.",
  ].join("\n");
}

export function buildAttachmentCatalogItem(
  original: readonly CompactionItem[],
  retained: readonly CompactionItem[],
  uploadTimes: AttachmentUploadTimes,
): CompactionItem | null {
  const retainedIds = new Set(attachmentRefsFromCompactionItems(retained).map((ref) => ref.fileId));
  const omittedRefs = attachmentRefsFromCompactionItems(original).filter(
    (ref) => !retainedIds.has(ref.fileId),
  );
  if (omittedRefs.length === 0) return null;
  // A platform record, not user input: system role, complete text, and placed
  // before the retained messages so it cannot read as part of the latest one.
  return {
    type: "message",
    role: "system",
    content: renderAttachmentCatalogText(omittedRefs, uploadTimes),
    [MODEL_ATTACHMENT_REFS_FIELD]: omittedRefs,
    [MODEL_ATTACHMENT_CATALOG_MARKER]: true,
    [MODEL_ATTACHMENT_CATALOG_RENDERED_FIELD]: true,
  };
}
