import type { RetainedArtifactMetadata } from "@opengeni/contracts";
import {
  RETAINED_IMAGE_MARKER,
  historyCallId,
  isInlineAudioContent,
  isInlineMediaContent,
  retainedReceiptFromDirectOutput,
  retainedReceiptFromImageContent,
} from "./image-content";
import type { RetainedImageReceipts } from "./inline-images";

/** Replace only new screenshot bytes with a compact receipt before first persistence. */
export function compactRetainedScreenshotHistory(
  history: Array<Record<string, unknown>>,
  receiptsByCallId: ReadonlyMap<string, RetainedImageReceipts>,
): Array<Record<string, unknown>> {
  if (receiptsByCallId.size === 0) return history;
  return history.map((item) => {
    const callId = historyCallId(item);
    const receipt = callId ? receiptsByCallId.get(callId) : undefined;
    if (!receipt) return item;
    if (
      !isReceiptList(receipt) &&
      typeof item.output === "string" &&
      item.output.startsWith("data:image/")
    ) {
      return {
        ...item,
        output: { type: RETAINED_IMAGE_MARKER, artifact: receipt },
      };
    }
    if (
      item.output &&
      typeof item.output === "object" &&
      !Array.isArray(item.output) &&
      Array.isArray((item.output as Record<string, unknown>).content)
    ) {
      const result = item.output as Record<string, unknown>;
      const content = compactInlineImageContent(result.content as unknown[], receipt);
      return content.changed ? { ...item, output: { ...result, content: content.entries } } : item;
    }
    if (!Array.isArray(item.output)) return item;
    const output = compactInlineImageContent(item.output, receipt);
    return output.changed ? { ...item, output: output.entries } : item;
  });
}

function isReceiptList(
  receipts: RetainedImageReceipts,
): receipts is ReadonlyArray<RetainedArtifactMetadata | null> {
  return Array.isArray(receipts);
}

function compactInlineImageContent(
  entries: unknown[],
  receipts: RetainedImageReceipts,
): { entries: unknown[]; changed: boolean } {
  let changed = false;
  let slot = 0;
  const compacted = entries.map((entry) => {
    if (!isInlineMediaContent(entry)) return entry;
    const receipt = isReceiptList(receipts) ? receipts[slot] : receipts;
    slot += 1;
    if (!receipt) return entry;
    changed = true;
    const record = entry as Record<string, unknown>;
    if (isInlineAudioContent(record)) {
      // Audio rides as an input file; its bytes come back from the receipt.
      return {
        type: "input_file",
        file: { type: RETAINED_IMAGE_MARKER, artifact: receipt },
        ...(typeof record.filename === "string" ? { filename: record.filename } : {}),
      };
    }
    if (record.type === "image") {
      return {
        type: "input_image",
        image: { type: RETAINED_IMAGE_MARKER, artifact: receipt },
      };
    }
    return {
      ...record,
      image: { type: RETAINED_IMAGE_MARKER, artifact: receipt },
    };
  });
  return { entries: compacted, changed };
}

/** Collect durable screenshot receipts before their provider-only expansion. */
export function collectRetainedScreenshotReceipts(
  history: ReadonlyArray<Record<string, unknown>>,
  target: Map<string, RetainedImageReceipts> = new Map(),
): Map<string, RetainedImageReceipts> {
  for (const item of history) {
    const callId = historyCallId(item);
    if (!callId) continue;
    const direct = retainedReceiptFromDirectOutput(item.output);
    if (direct) {
      target.set(callId, direct);
      continue;
    }
    const outputEntries = Array.isArray(item.output)
      ? item.output
      : item.output &&
          typeof item.output === "object" &&
          !Array.isArray(item.output) &&
          Array.isArray((item.output as Record<string, unknown>).content)
        ? ((item.output as Record<string, unknown>).content as unknown[])
        : null;
    if (!outputEntries) continue;
    // One receipt per image slot: a retained marker or an image kept inline.
    const slots: Array<RetainedArtifactMetadata | null> = [];
    for (const entry of outputEntries) {
      const receipt = retainedReceiptFromImageContent(entry);
      if (receipt) slots.push(receipt);
      else if (isInlineMediaContent(entry)) slots.push(null);
    }
    const retained = slots.filter((slot): slot is RetainedArtifactMetadata => slot !== null);
    if (retained.length === 0) continue;
    // A result whose images all share one receipt (the screenshot tools) keeps
    // the single-receipt form; anything else is matched image by image.
    target.set(
      callId,
      retained.length === slots.length &&
        retained.every((receipt) => receipt.artifactId === retained[0]!.artifactId)
        ? retained[0]!
        : slots,
    );
  }
  return target;
}
