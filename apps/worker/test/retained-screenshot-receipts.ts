import type { RetainedImageReceipts } from "../src/activities/retained-screenshots/inline-images";
import { collectRetainedScreenshotReceipts } from "../src/activities/retained-screenshots/run-state";

type Item = Record<string, unknown>;

/** The screenshot receipts in every copy of the history a serialized RunState holds. */
export function collectRetainedScreenshotRunStateReceipts(
  serialized: string,
): Map<string, RetainedImageReceipts> {
  const state = JSON.parse(serialized) as {
    originalInput?: Item[];
    generatedItems?: Array<{ rawItem: Item }>;
    modelResponses?: Array<{ output: Item[] }>;
    lastModelResponse?: { output: Item[] };
  };
  return collectRetainedScreenshotReceipts([
    ...(state.originalInput ?? []),
    ...(state.generatedItems ?? []).map((item) => item.rawItem),
    ...(state.modelResponses ?? []).flatMap((response) => response.output),
    ...(state.lastModelResponse?.output ?? []),
  ]);
}
