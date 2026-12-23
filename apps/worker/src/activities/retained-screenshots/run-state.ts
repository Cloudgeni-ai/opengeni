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

/**
 * Compact every protocol-item copy inside an SDK RunState before persistence.
 * The traversal intentionally mirrors the repository's existing serialized
 * RunState sanitizers. A parse failure or no-op returns the original string.
 */
export function compactRetainedScreenshotRunState(
  serialized: string,
  receiptsByCallId: ReadonlyMap<string, RetainedImageReceipts>,
): string {
  if (receiptsByCallId.size === 0) return serialized;
  const parsed = parseSerializedRunState(serialized);
  if (!parsed) return serialized;
  let changed = false;
  visitSerializedRunStateItemArrays(parsed, (items) => {
    const compacted = compactRetainedScreenshotHistory(items, receiptsByCallId);
    if (compacted !== items && compacted.some((item, index) => item !== items[index])) {
      items.splice(0, items.length, ...compacted);
      changed = true;
    }
  });
  return changed ? JSON.stringify(parsed) : serialized;
}

export function collectRetainedScreenshotRunStateReceipts(
  serialized: string,
  target: Map<string, RetainedImageReceipts> = new Map(),
): Map<string, RetainedImageReceipts> {
  const parsed = parseSerializedRunState(serialized);
  if (!parsed) return target;
  visitSerializedRunStateItemArrays(parsed, (items) => {
    collectRetainedScreenshotReceipts(items, target);
  });
  return target;
}

function parseSerializedRunState(serialized: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(serialized);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function visitSerializedRunStateItemArrays(
  root: Record<string, unknown>,
  visitor: (items: Array<Record<string, unknown>>) => void,
): void {
  const originalInput = root.originalInput;
  if (Array.isArray(originalInput)) {
    visitor(originalInput as Array<Record<string, unknown>>);
  }
  if (Array.isArray(root.generatedItems)) {
    for (const wrapper of root.generatedItems) {
      if (!wrapper || typeof wrapper !== "object" || Array.isArray(wrapper)) continue;
      const record = wrapper as Record<string, unknown>;
      const rawItem = record.rawItem;
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const items = [rawItem as Record<string, unknown>];
      visitor(items);
      if (items[0] !== rawItem) record.rawItem = items[0];
    }
  }
  if (Array.isArray(root.modelResponses)) {
    for (const response of root.modelResponses) {
      if (!response || typeof response !== "object" || Array.isArray(response)) continue;
      const output = (response as Record<string, unknown>).output;
      if (Array.isArray(output)) visitor(output as Array<Record<string, unknown>>);
    }
  }
  const lastModelResponse = root.lastModelResponse;
  if (
    lastModelResponse &&
    typeof lastModelResponse === "object" &&
    !Array.isArray(lastModelResponse)
  ) {
    const output = (lastModelResponse as Record<string, unknown>).output;
    if (Array.isArray(output)) visitor(output as Array<Record<string, unknown>>);
  }
}
