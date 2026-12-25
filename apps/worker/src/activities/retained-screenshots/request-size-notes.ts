import {
  ANTHROPIC_IMAGE_MAX_ENCODED_BYTES,
  type AnthropicRequestSizeError,
  compactionPrefixCuts,
} from "@opengeni/runtime";
import {
  countShownHistoryImages,
  HISTORY_IMAGES_KEPT,
  historyImagesToOmit,
  historyImagesToOmitForTurn,
  type HistoryImageRow,
} from "./history-omission";
import {
  historyEntryImage,
  historyOutputEntries,
  isDirectHistoryImage,
  isHistoryEntryImage,
} from "./image-content";

type StoredRow = HistoryImageRow & { id: string };

/** Index of the first row of the newest step, whose tool results the model hasn't seen yet. */
function newestStepStart(rows: readonly StoredRow[]): number {
  return compactionPrefixCuts(rows.map((row) => row.item)).at(-1) ?? 0;
}

/**
 * The rows whose images become the ordinary omitted-image note, by the rule a
 * turn applies at its start, but keeping every image of the newest step. When
 * that rule leaves out no more than the refused request already did, every
 * older image goes: the model has seen them, so they go before any text and
 * before an unseen image. A row is noted whole, so an image `activeTurnId`'s
 * rule already left out never comes back when the noted ones stop counting.
 */
export function olderImageRowsToNote(
  rows: readonly StoredRow[],
  activeTurnId?: string | null,
): string[] {
  const start = newestStepStart(rows);
  let total = 0;
  let newest = 0;
  for (const [index, row] of rows.entries()) {
    const images = countShownHistoryImages(row);
    total += images;
    if (index >= start) newest += images;
  }
  const omitted = historyImagesToOmitForTurn(rows, undefined, activeTurnId);
  if (omitted >= total - newest) return [];
  const batches = historyImagesToOmit(total, Math.max(HISTORY_IMAGES_KEPT, newest));
  let remaining = batches > omitted ? batches : total - newest;
  const noted: string[] = [];
  for (const row of rows.slice(0, start)) {
    if (remaining <= 0) break;
    const images = countShownHistoryImages(row);
    if (images === 0) continue;
    remaining -= images;
    noted.push(row.id);
  }
  return noted;
}

/** Base64 bytes one image takes in a request, at most: larger ones are sent smaller. */
function encodedImageBytes(image: unknown): number {
  const marker = image as { artifact?: { originalBytes?: unknown } } | null;
  const encoded =
    typeof image === "string"
      ? image.length
      : typeof marker?.artifact?.originalBytes === "number"
        ? Math.ceil(marker.artifact.originalBytes / 3) * 4
        : ANTHROPIC_IMAGE_MAX_ENCODED_BYTES;
  return Math.min(encoded, ANTHROPIC_IMAGE_MAX_ENCODED_BYTES);
}

function shownImageBytes(row: StoredRow): number {
  if (countShownHistoryImages(row) === 0) return 0;
  const { output } = row.item;
  if (isDirectHistoryImage(output)) return encodedImageBytes(output);
  let bytes = 0;
  for (const entry of historyOutputEntries(row.item) ?? []) {
    if (!isHistoryEntryImage(entry)) continue;
    const { data } = entry as { data?: unknown };
    bytes += encodedImageBytes(typeof data === "string" ? data : historyEntryImage(entry));
  }
  return bytes;
}

/**
 * The newest rows of the newest step to note so that the rest of its images
 * fit; they stay in order, so the model sees the first ones. Before a
 * checkpoint this applies only when the step's images alone exceed the limit,
 * so no checkpoint could make room. After one that freed too little,
 * the whole excess comes from this step. Sizes are estimates from the stored
 * images, scaled down to what the refused request carried; one that still
 * doesn't fit notes further rows next time.
 */
export function unseenImageRowsToNote(
  rows: readonly StoredRow[],
  { requestSize, rejection }: Pick<AnthropicRequestSizeError, "requestSize" | "rejection">,
  when: "before_checkpoint" | "after_checkpoint",
): string[] {
  const start = newestStepStart(rows);
  let estimated = 0;
  for (const row of rows) estimated += shownImageBytes(row);
  if (estimated === 0) return [];
  const scale = Math.min(1, requestSize.imageBase64Bytes / estimated);
  const step = rows
    .slice(start)
    .map((row) => ({ id: row.id, bytes: shownImageBytes(row) * scale }))
    .filter((row) => row.bytes > 0);
  let excess: number;
  if (when === "before_checkpoint") {
    // A 413 doesn't say its limit, so a checkpoint is tried first.
    if (rejection !== "preflight") return [];
    const alone = step.reduce((sum, row) => sum + row.bytes, 0);
    excess = alone + requestSize.systemBytes + requestSize.toolsBytes - requestSize.limitBytes;
    if (excess <= 0) return [];
  } else {
    const limit =
      rejection === "preflight"
        ? requestSize.limitBytes
        : Math.min(requestSize.limitBytes, requestSize.requestBytes / 2);
    excess = Math.max(1, requestSize.requestBytes - limit);
  }
  const noted: string[] = [];
  for (const row of step.reverse()) {
    if (excess <= 0) break;
    noted.push(row.id);
    excess -= row.bytes;
  }
  return noted;
}
