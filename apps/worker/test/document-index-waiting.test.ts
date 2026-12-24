import { expect, test } from "bun:test";
import {
  DOCUMENT_INDEX_LAST_ROUND,
  documentIndexDelayMs,
  documentIndexRoundWorkflowId,
} from "../src/document-index-contract";

test("each round has its own id, which doesn't grow", () => {
  const first = documentIndexRoundWorkflowId("document-index-1", 1);
  expect(first).toBe("document-index-1:round-1");
  expect(documentIndexRoundWorkflowId(first, 2)).toBe("document-index-1:round-2");
});

test("the delay grows, stays within minutes and lasts more than a day in all", () => {
  expect(documentIndexDelayMs(0, 0)).toBe(7_500);
  expect(documentIndexDelayMs(3, 0.5)).toBe(40_000);
  expect(documentIndexDelayMs(DOCUMENT_INDEX_LAST_ROUND, 1)).toBe(375_000);
  let total = 0;
  for (let round = 0; round < DOCUMENT_INDEX_LAST_ROUND; round += 1) {
    total += documentIndexDelayMs(round, 0);
  }
  expect(total).toBeGreaterThan(24 * 60 * 60 * 1000);
});
