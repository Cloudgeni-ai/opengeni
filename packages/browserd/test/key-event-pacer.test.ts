import { expect, test } from "bun:test";
import { keyEventPacer } from "../src/cdp-driver/keys";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("each key event starts a full interval after the one before has been handled", async () => {
  const pace = keyEventPacer(15);
  const spans: { start: number; end: number }[] = [];
  // The page takes its time with some events: the next one still waits a
  // whole interval after it, so the page never sees two events closer
  // together than the interval.
  for (const handling of [12, 0, 20, 1, 0]) {
    await pace(async () => {
      const start = performance.now();
      await sleep(handling);
      spans.push({ start, end: performance.now() });
    });
  }
  expect(spans).toHaveLength(5);
  for (let index = 1; index < spans.length; index += 1) {
    expect(spans[index]!.start - spans[index - 1]!.end).toBeGreaterThanOrEqual(14.5);
  }
});

test("a failed event still spaces the next one, and its error reaches the caller", async () => {
  const pace = keyEventPacer(15);
  let failedAt = 0;
  await expect(
    pace(async () => {
      failedAt = performance.now();
      throw new Error("send failed");
    }),
  ).rejects.toThrow("send failed");
  const value = await pace(async () => performance.now());
  expect(value - failedAt).toBeGreaterThanOrEqual(14.5);
});
